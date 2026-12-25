  function el(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // --- Custom dropdown ----------------------------------------------------
  //
  // Every dropdown in the playground is this one component, built in
  // the console's own design system: a pill trigger shaped like the
  // text fields, and a rounded list under it. No native select, and
  // no operating-system picker, appears anywhere in the interface.
  // The control keeps the contract the rest of the playground already
  // uses: reading .value gives the chosen option's value, setting
  // .value chooses an option (an unknown value clears the choice,
  // as a native select does), .disabled turns it off, setOptions
  // replaces the choices, and a choice made by the user fires input
  // then change on the control. A hidden input carries the name, so
  // a surrounding form still submits the value.
  //
  // Keyboard: Enter, Space or an arrow key opens the list; arrows,
  // Home and End move; typing jumps to a matching label; Enter or
  // Space chooses; Escape closes without choosing; Tab closes and
  // moves on. Clicking outside closes it. Only one list is open at
  // a time. Focus stays on the trigger, with the active option named
  // through aria-activedescendant.

  let dropdownSequence = 0;
  let openDropdown = null;

  document.addEventListener('pointerdown', (event) => {
    if (openDropdown && !openDropdown.contains(event.target)) {
      openDropdown.closeDropdown();
    }
  });

  function buildDropdown(root, config) {
    const uid = 'pg-dropdown-' + (++dropdownSequence);
    let options = [];
    let value = '';
    let disabled = false;
    let isOpen = false;
    let activeIndex = -1;
    let typeahead = '';
    let typeaheadTimer = null;

    root.classList.add('pg-dropdown');
    root.replaceChildren();

    const trigger = el('button');
    trigger.type = 'button';
    trigger.className = 'pg-dropdown-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', uid + '-list');
    const valueLabel = el('span');
    valueLabel.className = 'pg-dropdown-value';
    valueLabel.id = uid + '-value';
    const chevron = el('span');
    chevron.className = 'pg-dropdown-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.innerHTML =
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9.5l6 6 6-6"/></svg>';
    trigger.append(valueLabel, chevron);

    const list = el('ul');
    list.className = 'pg-dropdown-list';
    list.id = uid + '-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;

    let hiddenInput = null;
    if (config.name) {
      hiddenInput = document.createElement('input');
      hiddenInput.type = 'hidden';
      hiddenInput.name = config.name;
    }
    root.append(trigger, list);
    if (hiddenInput) root.append(hiddenInput);

    function selectedIndex() {
      return options.findIndex((option) => option.value === value);
    }

    function render() {
      const index = selectedIndex();
      valueLabel.textContent = index >= 0 ? options[index].label : '';
      root.dataset.value = value;
      if (hiddenInput) hiddenInput.value = value;
      trigger.disabled = disabled;
      if (hiddenInput) hiddenInput.disabled = disabled;
      root.classList.toggle('is-disabled', disabled);
      root.classList.toggle('is-open', isOpen);
      trigger.setAttribute('aria-expanded', String(isOpen));
      list.hidden = !isOpen;
      list.replaceChildren();
      options.forEach((option, optionIndex) => {
        const item = el('li', option.label);
        item.id = uid + '-option-' + optionIndex;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(optionIndex === index));
        item.dataset.value = option.value;
        if (optionIndex === activeIndex) item.classList.add('active');
        item.addEventListener('pointerdown', (event) => event.preventDefault());
        item.addEventListener('mouseenter', () => setActive(optionIndex));
        item.addEventListener('click', () => choose(optionIndex));
        list.append(item);
      });
      if (isOpen && activeIndex >= 0) {
        trigger.setAttribute('aria-activedescendant', uid + '-option-' + activeIndex);
      } else {
        trigger.removeAttribute('aria-activedescendant');
      }
    }

    function scrollActiveIntoList() {
      const item = list.children[activeIndex];
      if (!item) return;
      if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
      else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
      }
    }

    function setActive(index) {
      if (options.length === 0) return;
      const next = ((index % options.length) + options.length) % options.length;
      if (next === activeIndex) return;
      activeIndex = next;
      render();
      scrollActiveIntoList();
    }

    function open() {
      if (disabled || isOpen || options.length === 0) return;
      if (openDropdown && openDropdown !== root) openDropdown.closeDropdown();
      isOpen = true;
      openDropdown = root;
      const index = selectedIndex();
      activeIndex = index >= 0 ? index : 0;
      render();
      // A list that would run past the foot of the window opens
      // above the trigger instead, when there is room there.
      const rect = trigger.getBoundingClientRect();
      const listHeight = Math.min(list.scrollHeight, 264);
      root.classList.toggle(
        'open-up',
        rect.bottom + listHeight + 12 > window.innerHeight && rect.top > listHeight + 12,
      );
      scrollActiveIntoList();
    }

    function close() {
      if (!isOpen) return;
      isOpen = false;
      if (openDropdown === root) openDropdown = null;
      render();
    }
    root.closeDropdown = close;

    function choose(index) {
      if (disabled || index < 0 || index >= options.length) return;
      const next = options[index].value;
      const changed = next !== value;
      value = next;
      close();
      render();
      trigger.focus();
      if (changed) {
        root.dispatchEvent(new Event('input', { bubbles: true }));
        root.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    trigger.addEventListener('click', () => {
      if (isOpen) close();
      else open();
    });

    trigger.addEventListener('keydown', (event) => {
      if (disabled) return;
      const key = event.key;
      if (!isOpen) {
        if (key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp') {
          event.preventDefault();
          open();
          if (key === 'ArrowUp') setActive(selectedIndex() >= 0 ? selectedIndex() : options.length - 1);
        }
        return;
      }
      if (key === 'ArrowDown') {
        event.preventDefault();
        setActive(activeIndex + 1);
      } else if (key === 'ArrowUp') {
        event.preventDefault();
        setActive(activeIndex - 1);
      } else if (key === 'Home') {
        event.preventDefault();
        setActive(0);
      } else if (key === 'End') {
        event.preventDefault();
        setActive(options.length - 1);
      } else if (key === 'PageDown') {
        event.preventDefault();
        setActive(Math.min(activeIndex + 10, options.length - 1));
      } else if (key === 'PageUp') {
        event.preventDefault();
        setActive(Math.max(activeIndex - 10, 0));
      } else if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        choose(activeIndex);
      } else if (key === 'Escape') {
        event.preventDefault();
        close();
      } else if (key === 'Tab') {
        close();
      } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        typeahead += key.toLowerCase();
        window.clearTimeout(typeaheadTimer);
        typeaheadTimer = window.setTimeout(() => { typeahead = ''; }, 600);
        const start = typeahead.length === 1 ? activeIndex + 1 : activeIndex;
        for (let step = 0; step < options.length; step += 1) {
          const index = (start + step) % options.length;
          if (options[index].label.toLowerCase().startsWith(typeahead)) {
            setActive(index);
            break;
          }
        }
      }
    });
    // Space activates a button on key release; the keydown handler
    // above already handled it, so the release must not click again.
    trigger.addEventListener('keyup', (event) => {
      if (event.key === ' ') event.preventDefault();
    });

    Object.defineProperty(root, 'value', {
      get() { return value; },
      set(next) {
        const text = next === null || next === undefined ? '' : String(next);
        value = options.some((option) => option.value === text) ? text : '';
        render();
      },
    });
    Object.defineProperty(root, 'disabled', {
      get() { return disabled; },
      set(next) {
        disabled = Boolean(next);
        if (disabled) close();
        render();
      },
    });
    root.setOptions = (nextOptions, preferredValue) => {
      options = (nextOptions || []).map((option) => ({
        value: String(option.value),
        label: String(option.label),
      }));
      if (preferredValue !== undefined) {
        // An unknown preferred value clears the choice, the way
        // assigning an unknown value to a native select does.
        value = options.some((option) => option.value === String(preferredValue))
          ? String(preferredValue)
          : '';
      } else if (!options.some((option) => option.value === value)) {
        value = options.length > 0 ? options[0].value : '';
      }
      if (isOpen) activeIndex = Math.max(selectedIndex(), 0);
      render();
    };

    root.setOptions(config.options || [], config.value);
    return root;
  }

  function createDropdown(config) {
    const root = el('div');
    if (config.id) root.id = config.id;
    if (config.className) root.className = config.className;
    return buildDropdown(root, config);
  }

  // The label beside a dropdown names it for assistive technology
  // and, when clicked, puts focus on the trigger, the way clicking
  // a label focuses a text field.
  function wireDropdownLabel(label, root) {
    if (!label || !root || !root.classList.contains('pg-dropdown')) return;
    if (root.id && !label.id) label.id = root.id + '-label';
    const trigger = root.querySelector('.pg-dropdown-trigger');
    const valueLabel = root.querySelector('.pg-dropdown-value');
    if (trigger && label.id) {
      trigger.setAttribute(
        'aria-labelledby',
        valueLabel && valueLabel.id ? label.id + ' ' + valueLabel.id : label.id,
      );
    }
    const list = root.querySelector('.pg-dropdown-list');
    if (list && label.id) list.setAttribute('aria-labelledby', label.id);
    label.addEventListener('click', (event) => {
      event.preventDefault();
      if (trigger && !root.disabled) trigger.focus();
    });
  }

  // The dropdowns written into the page itself: each shell
  // carries its choices as spans with data-value, which become the
  // component's options here, before anything reads their values.
  for (const root of document.querySelectorAll('.pg-dropdown')) {
    const options = [...root.querySelectorAll(':scope > span[data-value]')].map((span) => ({
      value: span.dataset.value,
      label: span.textContent.trim(),
    }));
    buildDropdown(root, { name: root.dataset.name || '', options });
    if (root.id) {
      wireDropdownLabel(document.querySelector('label[for="' + root.id + '"]'), root);
    }
  }

  function receiptRow(label, value) {
    const row = document.createElement('tr');
    const head = el('th', label);
    head.scope = 'row';
    row.append(head, el('td', value));
    return row;
  }

  // Every error the playground shows is presented the same way: one
  // plain sentence saying what happened (the server's own message),
  // the next step when one exists, and the technical code small
  // beneath, for bug reports, never as the whole message. The map
  // from a code to its next step lives here; a code with no entry
  // gets the sentence and the code only.
  function errorNextStep(code) {
    switch (code) {
      case 'UNAUTHORIZED':
        return currentApiKey()
          ? { button: 'settings', text: 'The API key in Settings was not accepted. It may be wrong, or it may have been revoked. Check it in Settings.' }
          : { button: 'settings', text: 'This server requires an API key and none is saved. Add one in Settings.' };
      case 'FORBIDDEN':
        return { note: 'The API key in Settings does not carry the scope this action needs. A key\u2019s scopes are set when the key is created, in the Keys section.' };
      case 'QUOTA_EXCEEDED':
        return { note: 'The key has used its monthly quota. Wait for the next month, or have the operator raise the quota for the key in the Keys section.' };
      case 'RATE_LIMITED':
      case 'TOO_MANY_CONCURRENT':
        return { note: 'Wait a few seconds and try again.' };
      case 'MODEL_NOT_CONFIGURED':
        return { button: 'settings', text: 'A model is chosen in Settings, but the provider itself is configured on the server. Settings shows what this server has.' };
      case 'TRANSCRIPTION_NOT_CONFIGURED':
        return { note: 'Transcription is not configured on this server. The operator sets the PAGEGLEAN_TRANSCRIBE_BASE_URL, PAGEGLEAN_TRANSCRIBE_API_KEY and PAGEGLEAN_TRANSCRIBE_MODEL variables on the server to turn it on.' };
      case 'SEARCH_UNAVAILABLE':
        return { note: 'The search service did not answer, and no results were made up in its place. Try again later.' };
      case 'BLOCKED_ADDRESS':
        return { note: 'PageGlean refuses private, reserved and otherwise blocked addresses, so a page at such an address cannot be read. Check the address; an operator can allow a range on the server when it is theirs.' };
      case 'ROBOTS_DISALLOWED':
        return { note: 'The site\u2019s robots.txt does not allow PageGlean to read that page, and PageGlean follows it. There is no setting here that overrides a site\u2019s robots.txt.' };
      case 'HTTP_ERROR':
        return { note: 'The site answered with an error status, which the message above names. The page may have moved, or the site may refuse the request.' };
      case 'RENDER_FAILED':
        return { note: 'The page could not be rendered in the browser. Try again, or try the page without browser actions.' };
      case 'INVALID_REQUEST':
      case 'INVALID_URL':
        return { note: 'Check the fields the message names and try again.' };
      default:
        return null;
    }
  }

  function showError(output, code, message) {
    output.replaceChildren();
    const box = el('div');
    box.className = 'error';
    box.append(el('p', message));
    const step = errorNextStep(code);
    if (step) {
      const stepBox = el('div');
      stepBox.className = 'next-step';
      if (step.button === 'settings') {
        stepBox.append(el('p', step.text));
        const button = el('button', 'Open Settings');
        button.type = 'button';
        button.addEventListener('click', () => activateSection('settings'));
        stepBox.append(button);
      } else {
        stepBox.append(el('p', step.note));
      }
      box.append(stepBox);
    }
    box.append(Object.assign(el('p', code), { className: 'code' }));
    output.append(box);
    // The error box sits under a long form, often below the fold:
    // name the failure on the section status line (callers clear
    // that line right after this returns, so set it a tick later)
    // and bring the box into view when it is off screen.
    const panel = output.closest('section') || output.parentElement;
    const statusLine = panel ? panel.querySelector('.status') : null;
    if (statusLine) {
      queueMicrotask(() => {
        statusLine.textContent = 'Failed. The error is shown below.';
      });
    }
    requestAnimationFrame(() => {
      const rect = box.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight) {
        box.scrollIntoView({ block: 'center' });
      }
    });
  }

  // The plain next step for a failure inside a job's results, read
  // from the failure's own words (job failures carry a message, not
  // a code).
  function failureNote(errorText) {
    const text = String(errorText || '').toLowerCase();
    if (text.includes('robots')) return 'The site\u2019s robots.txt does not allow this page to be read.';
    if (text.includes('blocked') || text.includes('private') || text.includes('reserved')) {
      return 'The address is one PageGlean refuses: private, reserved or otherwise blocked.';
    }
    if (text.includes('fetch') || text.includes('timed out') || text.includes('timeout')) {
      return 'The page could not be fetched; the site may be down, slow, or the address wrong.';
    }
    return null;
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

  async function deleteJson(path) {
    const response = await fetch(path, { method: 'DELETE', headers: authHeaders() });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, data };
  }

  // --- Settings -------------------------------------------------------
  //
  // The API key and the model choice live in Settings, not on the
  // front screen. Both are kept in this tab's session storage. The
  // provider itself is the server operator's: the playground reads
  // its name and its models from GET /api/config/summary, which
  // serves names only, and a provider key never enters the browser.

  const settingsApiKeyInput = document.getElementById('settings-api-key');
  settingsApiKeyInput.value = currentApiKey();
  settingsApiKeyInput.addEventListener('change', () => {
    try {
      const value = settingsApiKeyInput.value.trim();
      if (value) sessionStorage.setItem('pageglean-api-key', value);
      else sessionStorage.removeItem('pageglean-api-key');
    } catch (error) {
      // Session storage unavailable; the key simply will not persist.
    }
    refreshPlaygroundTools();
  });
  document.getElementById('settings-server').textContent = window.location.origin;
  document.getElementById('settings-read-example').textContent =
    window.location.origin + '/read/https://example.com/article';

  // The default scrape preset lives in Settings and is applied to
  // the Scrape view picker; changing it there for one scrape does
  // not rewrite the default. The price is the reader's own figure
  // for the receipt estimate, kept in this tab only.
  const settingsPreset = document.getElementById('settings-preset');
  const scrapePreset = document.getElementById('scrape-preset');
  function storedPreset() {
    try {
      const value = localStorage.getItem('pageglean-preset');
      return ['reader', 'index', 'research', 'agent'].includes(value) ? value : 'none';
    } catch (error) {
      return 'none';
    }
  }
  settingsPreset.value = storedPreset();
  scrapePreset.value = storedPreset();
  settingsPreset.addEventListener('change', () => {
    try {
      localStorage.setItem('pageglean-preset', settingsPreset.value);
    } catch (error) {
      // Storage unavailable; the choice lasts for this page.
    }
    scrapePreset.value = settingsPreset.value;
    refreshPlaygroundTools();
  });
  const settingsPrice = document.getElementById('settings-price');
  try {
    settingsPrice.value = sessionStorage.getItem('pageglean-price-per-1k') || '';
  } catch (error) {
    settingsPrice.value = '';
  }
  settingsPrice.addEventListener('change', () => {
    try {
      if (settingsPrice.value) {
        sessionStorage.setItem('pageglean-price-per-1k', settingsPrice.value);
      } else {
        sessionStorage.removeItem('pageglean-price-per-1k');
      }
    } catch (error) {
      // Session storage unavailable; the price lasts for this page.
    }
  });
  function pricePerThousand() {
    const value = Number(settingsPrice.value);
    return settingsPrice.value !== '' && Number.isFinite(value) && value >= 0 ? value : null;
  }

  const settingsAdminTokenInput = document.getElementById('settings-admin-token');
  settingsAdminTokenInput.value = storedAdminToken();
  settingsAdminTokenInput.addEventListener('change', () => {
    try {
      const value = settingsAdminTokenInput.value.trim();
      if (value) sessionStorage.setItem('pageglean-admin-token', value);
      else sessionStorage.removeItem('pageglean-admin-token');
    } catch (error) {
      // Session storage unavailable; the token will not persist.
    }
  });

  let configSummary = null;
  let configSummaryPromise = null;

  function loadConfigSummary() {
    if (!configSummaryPromise) {
      configSummaryPromise = (async () => {
        try {
          const { ok, data } = await getJson('/api/config/summary');
          if (ok) configSummary = data;
        } catch (error) {
          // The status line in Settings keeps its reading note.
        }
        renderSettings();
        return configSummary;
      })();
    }
    return configSummaryPromise;
  }

  function savedModelChoice() {
    try {
      return JSON.parse(sessionStorage.getItem('pageglean-model-choice') || '{}');
    } catch (error) {
      return {};
    }
  }

  function saveModelChoice() {
    try {
      sessionStorage.setItem('pageglean-model-choice', JSON.stringify({
        model: document.getElementById('settings-model').value,
        submodel: document.getElementById('settings-submodel').value,
        custom: document.getElementById('settings-custom-model').value.trim(),
      }));
    } catch (error) {
      // Session storage unavailable; the choice lasts for this page.
    }
  }

  // The model the playground's AI-backed requests name: the custom
  // model when one is typed, then a chosen sub-model, then the model
  // choice, and nothing when no provider is configured (the controls
  // are disabled then, and the server would refuse a named model).
  function effectiveModel() {
    if (!configSummary || !configSummary.llm || !configSummary.llm.configured) return '';
    const custom = document.getElementById('settings-custom-model').value.trim();
    if (custom) return custom;
    const submodelField = document.getElementById('settings-submodel-field');
    const submodel = document.getElementById('settings-submodel').value;
    if (!submodelField.hidden && submodel) return submodel;
    return document.getElementById('settings-model').value || '';
  }

  function modelFamily(name) {
    if (name.includes(':')) return name.split(':')[0];
    if (name.includes('-')) return name.slice(0, name.lastIndexOf('-'));
    return name;
  }

  function renderSubmodels() {
    const modelSelect = document.getElementById('settings-model');
    const submodelSelect = document.getElementById('settings-submodel');
    const submodelField = document.getElementById('settings-submodel-field');
    const saved = savedModelChoice();
    const models = configSummary && configSummary.llm ? configSummary.llm.models || [] : [];
    const chosen = modelSelect.value;
    const siblings = models.filter(
      (name) => name !== chosen && modelFamily(name) === modelFamily(chosen),
    );
    submodelSelect.setOptions(
      [
        { value: '', label: 'Use the model above' },
        ...siblings.map((name) => ({ value: name, label: name })),
      ],
      siblings.includes(saved.submodel) ? saved.submodel : '',
    );
    submodelField.hidden = siblings.length === 0;
  }

  function renderSettings() {
    const status = document.getElementById('settings-llm-status');
    const providerSelect = document.getElementById('settings-provider');
    const modelSelect = document.getElementById('settings-model');
    const customInput = document.getElementById('settings-custom-model');
    const otherLine = document.getElementById('settings-other-providers');
    if (!configSummary) {
      status.textContent = 'The server\u2019s configuration could not be read. Reload the page to try again.';
      return;
    }
    const saved = savedModelChoice();
    if (typeof saved.custom === 'string') customInput.value = saved.custom;
    const llm = configSummary.llm || { configured: false };
    if (!llm.configured) {
      status.textContent =
        'No language model provider is configured on this server. The AI-backed actions (plain-word fields, schema inference, answering questions about a crawl) use their deterministic routes, which need no provider.';
      providerSelect.setOptions([{ value: '', label: 'None configured' }], '');
      modelSelect.setOptions([{ value: '', label: 'None configured' }], '');
      providerSelect.disabled = true;
      modelSelect.disabled = true;
      document.getElementById('settings-submodel').disabled = true;
      customInput.disabled = true;
      document.getElementById('settings-submodel-field').hidden = true;
    } else {
      status.textContent =
        'Provider: ' + llm.provider + '. The model the server is configured with is ' + llm.model + '.';
      providerSelect.setOptions(
        [{ value: llm.provider, label: llm.provider }],
        llm.provider,
      );
      modelSelect.setOptions(
        (llm.models || [llm.model]).map((name) => ({ value: name, label: name })),
        (llm.models || []).includes(saved.model) ? saved.model : llm.model,
      );
      providerSelect.disabled = true;
      modelSelect.disabled = false;
      document.getElementById('settings-submodel').disabled = false;
      customInput.disabled = false;
      renderSubmodels();
    }
    const describe = (entry) =>
      entry && entry.configured ? 'configured (model ' + entry.model + ')' : 'not configured';
    otherLine.textContent =
      'Embeddings on this server: ' + describe(configSummary.embeddings) +
      '. Transcription on this server: ' + describe(configSummary.transcription) + '.';
  }

  for (const id of ['settings-model', 'settings-submodel', 'settings-custom-model']) {
    document.getElementById(id).addEventListener('change', () => {
      if (id === 'settings-model') renderSubmodels();
      saveModelChoice();
      refreshConfigSummary();
      refreshPlaygroundTools();
    });
    document.getElementById(id).addEventListener('input', () => {
      if (id === 'settings-custom-model') {
        saveModelChoice();
        refreshPlaygroundTools();
      }
    });
  }
  void loadConfigSummary();

  // --- First-time setup prompts ---------------------------------------
  //
  // The first time an action needs something that lives in Settings,
  // a panel says so and offers the way there: a provider for the
  // AI-backed actions, an API key when the server requires one. Each
  // prompt is shown once per browser; later attempts get the plain
  // inline error or note instead.

  function promptSeen(kind) {
    try {
      return localStorage.getItem('pageglean-prompt-' + kind) === '1';
    } catch (error) {
      return true;
    }
  }

  function markPromptSeen(kind) {
    try {
      localStorage.setItem('pageglean-prompt-' + kind, '1');
    } catch (error) {
      // Storage unavailable; the prompt may show again.
    }
  }

  let setupPromptResolve = null;

  // The tour and the setup prompt are both cards fixed to the same
  // corner of the screen. Only one may be open at a time: shown
  // together, the later card covers the earlier one completely and
  // its buttons cannot be reached. Opening one closes the other.
  function hideSetupPrompt() {
    document.getElementById('setup-prompt').hidden = true;
    if (setupPromptResolve) {
      const resolve = setupPromptResolve;
      setupPromptResolve = null;
      resolve(false);
    }
  }

  function showSetupPrompt(kind) {
    return new Promise((resolve) => {
      document.getElementById('tour').hidden = true;
      setupPromptResolve = resolve;
      const heading = document.getElementById('setup-prompt-heading');
      const text = document.getElementById('setup-prompt-text');
      if (kind === 'llm') {
        heading.textContent = 'A language model is not configured on this server';
        text.textContent =
          'This action can use a language model when the server has one. Without one it runs its deterministic route instead, which needs no model. A provider is configured by the operator on the server; Settings shows what this server has, and holds the model choice for when one is there.';
      } else {
        heading.textContent = 'This server requires an API key';
        text.textContent =
          'Requests to this server need a pg- API key, and none is saved in this browser tab. Add one in Settings and then run the action again. Keys are created in the Keys section by whoever runs the server.';
      }
      const panel = document.getElementById('setup-prompt');
      panel.hidden = false;
      panel.scrollIntoView({ block: 'start' });
    });
  }

  function settleSetupPrompt(goToSettings) {
    document.getElementById('setup-prompt').hidden = true;
    if (goToSettings) activateSection('settings');
    if (setupPromptResolve) {
      const resolve = setupPromptResolve;
      setupPromptResolve = null;
      resolve(!goToSettings);
    }
  }

  document.getElementById('setup-prompt-settings').addEventListener('click', () => settleSetupPrompt(true));
  document.getElementById('setup-prompt-continue').addEventListener('click', () => settleSetupPrompt(false));

  // Runs before an AI-backed action. Returns false when the prompt
  // sent the user to Settings instead, and the action should not run.
  async function gateAiAction() {
    await loadConfigSummary();
    if (configSummary && !configSummary.llm.configured && !promptSeen('llm')) {
      markPromptSeen('llm');
      return showSetupPrompt('llm');
    }
    return true;
  }

  // When a request is refused for want of an API key and none is
  // saved, the first refusal becomes the guided prompt rather than a
  // bare error. Returns true when the prompt took the refusal.
  function authPromptTook(data) {
    if (
      data && data.error && data.error.code === 'UNAUTHORIZED' &&
      !currentApiKey() && !promptSeen('apikey')
    ) {
      markPromptSeen('apikey');
      void showSetupPrompt('apikey');
      return true;
    }
    return false;
  }

  // --- Navigation -------------------------------------------------------
  //
  // Two levels: the sidebar sections (Play, Jobs, Library,
  // Monitors, Schedules, Keys, Endpoints, with Settings in the
  // sidebar footer) and, inside Play, the mode tabs. currentView is the name the request-code
  // box and the shareable link work with: a mode name inside Play, a
  // section name elsewhere. Opening a section loads its data, so
  // every section shows the server's current state, with a loading
  // line, an empty state that says so, or the error presentation.

  const playModes = ['scrape', 'crawl', 'map', 'batch', 'extract'];
  const sections = ['play', 'jobs', 'library', 'monitors', 'schedules', 'keys', 'endpoints', 'settings'];
  const views = [...playModes, ...sections.filter((name) => name !== 'play')];
  let activeSection = 'play';
  let activeTab = 'scrape';
  let endpointsLoaded = false;

  function currentView() {
    return activeSection === 'play' ? activeTab : activeSection;
  }

  // The Play heading names the active mode and says in one plain
  // sentence what it does, the way the console's screens are titled.
  const playHeads = {
    scrape: ['Scrape', 'Turn one web page into clean markdown. Every result carries a receipt: time taken, engine used, and the token saving against the raw HTML.'],
    crawl: ['Crawl', 'Read a site page by page, following links from the starting address up to the depth and page count set. The job appears in Jobs while it runs, and its pages land there when it finishes.'],
    map: ['Map', 'List a site\u2019s addresses without reading the pages: the sitemap first, then a walk over the links, with duplicates removed and robots rules followed.'],
    batch: ['Batch', 'Read a list of addresses as one job. Each page comes back with its cleaned markdown, and the failures are named with their reasons.'],
    extract: ['Extract', 'Pull named fields out of a page: against a schema you write, fields you pick from the page itself, or fields described in plain words.'],
  };

  function activateTab(mode) {
    activeTab = mode;
    for (const other of playModes) {
      const selected = other === mode;
      document.getElementById('tab-' + other).setAttribute('aria-selected', String(selected));
      document.getElementById('panel-' + other).hidden = !selected;
    }
    const head = playHeads[mode];
    if (head) {
      document.getElementById('play-title').textContent = head[0];
      document.getElementById('play-lede').textContent = head[1];
    }
    refreshPlaygroundTools();
  }

  function activateSection(name) {
    activeSection = name;
    for (const other of sections) {
      const selected = other === name;
      const button = document.getElementById('section-' + other);
      if (selected) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
      document.getElementById('panel-' + other).hidden = !selected;
    }
    const tools = document.getElementById('playground-tools');
    if (tools) tools.hidden = name === 'keys';
    if (name === 'endpoints' && !endpointsLoaded) void loadEndpoints();
    if (name === 'settings') refreshConfigSummary();
    if (name === 'jobs') void loadJobs();
    if (name === 'library') void loadLibrary();
    if (name === 'monitors') void loadMonitors();
    if (name === 'schedules') void loadSchedules();
    if (name === 'keys') void refreshSession();
    // On narrow screens the nav is a sideways strip; bring the
    // chosen item fully into view instead of leaving it clipped
    // at the edge of the strip.
    if (window.innerWidth <= 900) {
      const button = document.getElementById('section-' + name);
      if (button) button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    refreshPlaygroundTools();
  }

  for (const mode of playModes) {
    document.getElementById('tab-' + mode).addEventListener('click', () => activateTab(mode));
  }
  for (const name of sections) {
    document.getElementById('section-' + name).addEventListener('click', () => activateSection(name));
  }

  // --- Theme --------------------------------------------------------------
  //
  // The choice is light, dark or system, set in Settings (Appearance)
  // and nowhere else: the chrome carries navigation and status only,
  // never a preference. The choice is remembered in this browser;
  // the first visit follows the system preference (theme-init.js set
  // it before the page painted), and System follows the device live.
  // The mark swaps to its dark-ground master so the brackets stay
  // legible; the amber dot does not change.

  const themeSelect = document.getElementById('settings-theme');

  function storedThemeChoice() {
    try {
      const value = localStorage.getItem('pageglean-theme');
      return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
    } catch (error) {
      return 'system';
    }
  }

  function systemTheme() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }

  function applyTheme(choice) {
    try {
      localStorage.setItem('pageglean-theme', choice);
    } catch (error) {
      // Storage unavailable; the theme lasts for this page.
    }
    document.documentElement.dataset.theme = choice === 'system' ? systemTheme() : choice;
    renderTheme();
  }

  function renderTheme() {
    const dark = document.documentElement.dataset.theme === 'dark';
    themeSelect.value = storedThemeChoice();
    document.getElementById('brand-mark').src = dark ? '/logo-dark.svg' : '/logo.svg';
  }

  themeSelect.addEventListener('change', () => applyTheme(themeSelect.value));
  if (window.matchMedia) {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (storedThemeChoice() === 'system') applyTheme('system');
    };
    if (query.addEventListener) query.addEventListener('change', onSystemChange);
  }
  renderTheme();

  // --- Top bar status -------------------------------------------------------
  //
  // A dot and two words in the top bar: whether the server answers.
  // The detail (which AI provider is configured, and its model) is
  // read from /health and the configuration summary and kept on the
  // line's title, and in full in Settings; refreshed when Settings
  // changes and when the Settings section is opened, without a page
  // reload.

  async function updateServerStatus() {
    const line = document.getElementById('server-status');
    const dot = document.getElementById('status-dot');
    const text = document.getElementById('status-text');
    if (!navigator.onLine) {
      dot.className = 'status-dot down';
      text.textContent = 'Offline';
      line.title = 'This browser is offline, so the server cannot be reached.';
      return;
    }
    let up = false;
    try {
      const health = await fetch('/health');
      up = health.ok;
    } catch (error) {
      up = false;
    }
    await loadConfigSummary();
    dot.className = 'status-dot ' + (up ? 'up' : 'down');
    if (!up) {
      text.textContent = 'Server not reachable';
      line.title = 'Check that PageGlean is running.';
      return;
    }
    text.textContent = 'Server up';
    line.title = configSummary && configSummary.llm && configSummary.llm.configured
      ? 'AI provider: ' + configSummary.llm.provider + ', model ' + configSummary.llm.model + '. Settings shows the configuration.'
      : 'AI provider: none configured. Settings shows the configuration.';
  }

  function refreshConfigSummary() {
    configSummaryPromise = null;
    void loadConfigSummary().then(() => updateServerStatus());
  }
  void updateServerStatus();
  window.addEventListener('offline', () => void updateServerStatus());
  window.addEventListener('online', () => void updateServerStatus());

  // --- Sidebar count badges -------------------------------------------------
  //
  // The Jobs and Monitors entries in the sidebar carry the live
  // counts from the API: how many jobs the server holds, and how
  // many monitors it watches. A count of zero hides the badge. The
  // counts refresh when the page opens and whenever the Jobs or
  // Monitors lists are read, and after a job run finishes here.

  function setNavBadge(name, count) {
    const badge = document.getElementById('nav-badge-' + name);
    if (!badge) return;
    badge.hidden = !(count > 0);
    badge.textContent = String(count);
  }

  async function refreshNavBadges() {
    try {
      const { ok, data } = await getJson('/api/jobs');
      if (ok) setNavBadge('jobs', data.count || 0);
    } catch (error) {
      // The badge keeps its last count.
    }
    try {
      const { ok, data } = await getJson('/api/monitors');
      if (ok) setNavBadge('monitors', (data.monitors || []).length);
    } catch (error) {
      // The badge keeps its last count.
    }
  }
  void refreshNavBadges();

  // --- Jump-to search ---------------------------------------------------------
  //
  // The top bar's search box is a jump list, not a text search: it
  // names every mode and section, filters them as text is typed,
  // and goes to the chosen one, by click or by keyboard. Ctrl K (or
  // Cmd K) focuses it from anywhere in the playground.

  const jumpInput = document.getElementById('jump-input');
  const jumpList = document.getElementById('jump-list');
  const jumpTargets = [
    ...playModes.map((mode) => ({
      label: playHeads[mode][0],
      group: 'Play',
      go: () => {
        activateSection('play');
        activateTab(mode);
      },
    })),
    { label: 'Jobs', group: 'Work', go: () => activateSection('jobs') },
    { label: 'Library', group: 'Work', go: () => activateSection('library') },
    { label: 'Monitors', group: 'Work', go: () => activateSection('monitors') },
    { label: 'Schedules', group: 'Work', go: () => activateSection('schedules') },
    { label: 'Keys', group: 'Developers', go: () => activateSection('keys') },
    { label: 'Endpoints', group: 'Developers', go: () => activateSection('endpoints') },
    { label: 'Settings', group: 'Settings', go: () => activateSection('settings') },
  ];
  let jumpMatches = [];
  let jumpActive = -1;

  function closeJump() {
    jumpInput.value = '';
    jumpList.hidden = true;
    jumpInput.setAttribute('aria-expanded', 'false');
    jumpActive = -1;
  }

  function markJumpActive() {
    [...jumpList.children].forEach((child, index) => {
      child.classList.toggle('active', index === jumpActive);
    });
  }

  function renderJump() {
    const query = jumpInput.value.trim().toLowerCase();
    jumpMatches = jumpTargets.filter((target) => target.label.toLowerCase().includes(query));
    jumpList.replaceChildren();
    jumpActive = jumpMatches.length > 0 ? 0 : -1;
    for (const target of jumpMatches) {
      const item = el('li');
      item.setAttribute('role', 'option');
      const group = el('span', target.group);
      group.className = 'jump-group';
      item.append(el('span', target.label), group);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        goJump(target);
      });
      jumpList.append(item);
    }
    if (jumpMatches.length === 0) {
      const empty = el('li', 'No section or mode matches.');
      empty.className = 'jump-empty';
      jumpList.append(empty);
    }
    jumpList.hidden = false;
    jumpInput.setAttribute('aria-expanded', 'true');
    markJumpActive();
  }

  function goJump(target) {
    closeJump();
    jumpInput.value = '';
    target.go();
    jumpInput.blur();
  }

  jumpInput.addEventListener('input', renderJump);
  jumpInput.addEventListener('focus', renderJump);
  jumpInput.addEventListener('blur', () => {
    // A click on a result lands first (it is handled on mousedown);
    // this only closes the list when focus simply leaves the box.
    setTimeout(closeJump, 120);
  });
  jumpInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (jumpMatches.length === 0) return;
      jumpActive = (
        jumpActive + (event.key === 'ArrowDown' ? 1 : -1) + jumpMatches.length
      ) % jumpMatches.length;
      markJumpActive();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (jumpActive >= 0 && jumpMatches[jumpActive]) goJump(jumpMatches[jumpActive]);
    } else if (event.key === 'Escape') {
      closeJump();
      jumpInput.blur();
    }
  });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      jumpInput.focus();
      jumpInput.select();
    }
  });
  document.addEventListener('click', (event) => {
    if (event.target && event.target.closest && !event.target.closest('.jump')) closeJump();
  });

  // --- Recent addresses ---------------------------------------------------
  //
  // The last eight addresses scraped or crawled from this browser,
  // in this browser's local storage only: addresses and which action
  // ran them, nothing else. Choosing one runs it again.

  function readRecents() {
    try {
      const parsed = JSON.parse(localStorage.getItem('pageglean-recents') || '[]');
      return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.url === 'string') : [];
    } catch (error) {
      return [];
    }
  }

  function recordRecent(url, kind) {
    if (!url) return;
    const list = readRecents().filter((entry) => !(entry.url === url && entry.kind === kind));
    list.unshift({ url, kind });
    try {
      localStorage.setItem('pageglean-recents', JSON.stringify(list.slice(0, 8)));
    } catch (error) {
      // Storage unavailable; recents last for this page only.
    }
    renderRecents();
  }

  function renderRecents() {
    const list = readRecents();
    const box = document.getElementById('recents');
    box.hidden = list.length === 0;
    const ul = document.getElementById('recents-list');
    ul.replaceChildren();
    for (const entry of list) {
      const item = el('li');
      const button = el('button', entry.url);
      button.type = 'button';
      button.title = (entry.kind === 'crawl' ? 'Crawl again: ' : 'Scrape again: ') + entry.url;
      button.addEventListener('click', () => {
        activateSection('play');
        if (entry.kind === 'crawl') {
          activateTab('crawl');
          document.getElementById('crawl-url-input').value = entry.url;
          document.getElementById('crawl-form').requestSubmit();
        } else {
          activateTab('scrape');
          document.getElementById('url-input').value = entry.url;
          document.getElementById('scrape-form').requestSubmit();
        }
      });
      item.append(button);
      ul.append(item);
    }
  }

  document.getElementById('recents-clear').addEventListener('click', () => {
    try {
      localStorage.removeItem('pageglean-recents');
    } catch (error) {
      // Nothing to clear.
    }
    renderRecents();
  });
  renderRecents();

  // --- Scrape -----------------------------------------------------------

  const form = document.getElementById('scrape-form');
  const input = document.getElementById('url-input');
  const button = document.getElementById('submit-button');
  const status = document.getElementById('status');
  const output = document.getElementById('output');
  // The last scrape and extraction results shown, kept so a shareable
  // link can carry the reference of the stored snapshot behind the
  // result on screen.
  let lastScrapeResult = null;
  let lastExtractResult = null;

  function selectorLines(id) {
    return document.getElementById(id).value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  // The scrape request the form describes, in one place so the
  // submit handler and the request code panel send the same body.
  function scrapeRequestBody(url, actions) {
    const preset = document.getElementById('scrape-preset').value;
    const target = selectorLines('scrape-target');
    const remove = selectorLines('scrape-remove');
    return {
      url,
      includeHtml: true,
      ...(preset && preset !== 'none' ? { preset } : {}),
      ...(document.getElementById('scrape-transcribe').checked
        ? { transcribeMedia: true }
        : {}),
      ...(document.getElementById('scrape-citations').checked
        ? { format: 'citations' }
        : {}),
      ...(document.getElementById('scrape-privacy').checked
        ? { privacyMode: true }
        : {}),
      ...(document.getElementById('scrape-embeddings').checked
        ? { includeEmbeddings: true }
        : {}),
      ...(document.getElementById('scrape-screenshot').checked
        ? { includeScreenshot: true }
        : {}),
      ...(document.getElementById('scrape-fit').checked
        ? { output: { fitMarkdown: true } }
        : {}),
      ...(target.length > 0 ? { targetSelectors: target } : {}),
      ...(remove.length > 0 ? { removeSelectors: remove } : {}),
      ...(actions ? { actions } : {}),
    };
  }

  function showResult(result) {
    lastScrapeResult = result;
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
    const price = pricePerThousand();
    if (price !== null && result.tokens) {
      body.append(receiptRow(
        'Estimated cost at your price',
        ((result.tokens.markdown / 1000) * price).toFixed(6) +
          ' (' + price + ' per 1,000 markdown tokens, set in Settings)',
      ));
    }
    if (Array.isArray(result.chunks)) {
      body.append(receiptRow('Chunks', String(result.chunks.length)));
    }
    if (result.output && result.output.format) {
      body.append(receiptRow('Output format', result.output.format));
    }
    if (result.cache) {
      body.append(receiptRow(
        'Cache',
        result.cache.hit ? 'Served from cache' : 'Fetched fresh (' + result.cache.mode + ')',
      ));
    }
    if (result.block) {
      body.append(receiptRow(
        'Block detected',
        result.block.reason + (result.block.vendor ? ' (' + result.block.vendor + ')' : ''),
      ));
    }
    if (Array.isArray(result.attempts) && result.attempts.length > 0) {
      body.append(receiptRow('Fetch attempts', String(result.attempts.length)));
    }
    if (Array.isArray(result.networkLog)) {
      body.append(receiptRow('Network log entries', String(result.networkLog.length)));
    }
    if (result.embeddings && Array.isArray(result.embeddings.chunks)) {
      body.append(receiptRow(
        'Embeddings',
        result.embeddings.chunks.length + ' vectors (' + result.embeddings.model + ')',
      ));
    }
    table.append(body);
    section.append(table);

    if (result.warnings && result.warnings.length > 0) {
      const box = el('div');
      box.className = 'warnings';
      for (const warning of result.warnings) box.append(el('p', warning));
      section.append(box);
    }

    const actionsRow = el('div');
    actionsRow.className = 'result-actions';
    const copyButton = el('button', 'Copy markdown');
    copyButton.type = 'button';
    copyButton.className = 'quiet';
    copyButton.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(result.markdown || '');
        status.textContent = 'The markdown is on your clipboard.';
      } catch (error) {
        status.textContent = 'Copy the markdown by hand from the box below.';
      }
    });
    const downloadButton = el('button', 'Download');
    downloadButton.type = 'button';
    downloadButton.className = 'quiet';
    downloadButton.addEventListener('click', () => {
      const blob = new Blob([result.markdown || ''], { type: 'text/markdown' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download =
        (result.title || 'page').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) + '.md';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 4000);
    });
    actionsRow.append(copyButton, downloadButton);
    section.append(actionsRow);

    if (Array.isArray(result.sources) && result.sources.length > 0) {
      const box = el('div');
      box.className = 'warnings';
      box.append(el('h3', 'Sources'));
      for (const source of result.sources) {
        box.append(el('p', '[' + source.index + '] ' + (source.title || source.url) + ' - ' + source.url));
      }
      section.append(box);
    }
    if (result.screenshot) {
      const shot = document.createElement('img');
      shot.className = 'result-screenshot';
      shot.alt = 'Screenshot of the rendered page';
      shot.src = 'data:image/png;base64,' + result.screenshot;
      section.append(shot);
    }
    const pre = el('pre', result.markdown || '(no content extracted)');
    pre.className = 'markdown';
    if (typeof result.html === 'string') {
      // The playground asks for the raw HTML with every scrape, so the
      // page as fetched stands beside the markdown it became.
      const panes = el('div');
      panes.className = 'result-panes';
      const markdownBox = el('div');
      markdownBox.append(el('h3', 'Cleaned markdown'), pre);
      const htmlBox = el('div');
      const htmlPre = el('pre', result.html || '(no HTML)');
      htmlPre.className = 'markdown';
      htmlBox.append(
        el('h3', 'Raw HTML' + (result.htmlTruncated ? ', cut at 1,000,000 characters' : '')),
        htmlPre,
      );
      panes.append(markdownBox, htmlBox);
      section.append(panes);
    } else {
      section.append(pre);
    }
    if (typeof result.fitMarkdown === 'string' && result.fitMarkdown !== '') {
      section.append(el('h3', 'Fit markdown'));
      const fitPre = el('pre', result.fitMarkdown);
      fitPre.className = 'markdown';
      section.append(fitPre);
    }
    if (Array.isArray(result.chunks) && result.chunks.length > 0) {
      section.append(el('h3', 'Chunks'));
      for (const chunk of result.chunks) {
        const head = (chunk.headingPath || []).join(' / ');
        section.append(el('p', 'Chunk ' + (chunk.index + 1) +
          (head ? ' (' + head + ')' : '') +
          ', about ' + chunk.tokenEstimate + ' tokens'));
        const chunkPre = el('pre', chunk.text || '');
        chunkPre.className = 'markdown';
        section.append(chunkPre);
      }
    }
    output.append(section);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const url = input.value.trim();
    if (!url) { status.textContent = 'Enter a web page address first.'; input.focus(); return; }
    const actions = readActionRows();
    if (actions === null) {
      status.textContent = 'Fix the browser actions first.';
      return;
    }
    button.disabled = true;
    status.textContent = 'Fetching and cleaning the page...';
    output.replaceChildren();
    try {
      const { ok, data } = await postJson('/api/scrape', scrapeRequestBody(url, actions));
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(output, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The scrape failed.');
        }
        status.textContent = '';
      } else {
        showResult(data);
        if (!(data.status >= 400)) recordRecent(url, 'scrape');
        status.textContent = 'Done.';
      }
    } catch (error) {
      showError(output, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    } finally {
      button.disabled = false;
    }
  });

  // --- Browser actions editor -----------------------------------------

  const actionRows = document.getElementById('action-rows');
  const actionStatus = document.getElementById('action-status');
  let actionRowSequence = 0;

  function actionControl(labelText, control, className) {
    const wrapper = el('div');
    wrapper.className = className ? 'field ' + className : 'field';
    const label = el('label', labelText);
    label.htmlFor = control.id;
    wrapper.append(label, control);
    wireDropdownLabel(label, control);
    return wrapper;
  }

  function addActionRow(action) {
    const row = el('div');
    row.className = 'action-row';
    const idBase = 'action-' + (++actionRowSequence);

    const typeSelect = createDropdown({
      id: idBase + '-type',
      className: 'action-type',
      options: [
        { value: 'wait', label: 'Wait' },
        { value: 'scroll', label: 'Scroll' },
        { value: 'click', label: 'Click an element' },
        { value: 'type', label: 'Type into a field' },
      ],
      value: action && action.type ? action.type : undefined,
    });

    const selectorInput = document.createElement('input');
    selectorInput.type = 'text';
    selectorInput.id = idBase + '-selector';
    selectorInput.className = 'action-selector';
    selectorInput.placeholder = '#reveal-btn';
    selectorInput.autocomplete = 'off';
    if (action && action.selector) selectorInput.value = action.selector;

    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.id = idBase + '-text';
    textInput.className = 'action-text';
    textInput.autocomplete = 'off';
    if (action && action.text) textInput.value = action.text;

    const amountInput = document.createElement('input');
    amountInput.type = 'number';
    amountInput.id = idBase + '-amount';
    amountInput.className = 'action-amount';
    if (action && action.type === 'wait' && action.ms !== undefined) amountInput.value = String(action.ms);
    if (action && action.type === 'scroll' && action.amount !== undefined) amountInput.value = String(action.amount);

    const removeButton = el('button', 'Remove action');
    removeButton.type = 'button';
    removeButton.className = 'quiet';
    removeButton.addEventListener('click', () => {
      row.remove();
      refreshPlaygroundTools();
    });

    row.append(
      actionControl('Action', typeSelect),
      actionControl('Element selector, for click and type', selectorInput),
      actionControl('Text to type', textInput),
      actionControl('Milliseconds to wait, or pixels to scroll', amountInput),
      removeButton,
    );
    actionRows.append(row);
    refreshPlaygroundTools();
  }

  document.getElementById('action-add').addEventListener('click', () => addActionRow(null));

  // Reads the editor into the actions array the scrape request takes.
  // Returns undefined when no steps are defined, and null when a step
  // is incomplete (the status line says which and the scrape does not
  // run). With quiet set, an incomplete editor reads as no steps,
  // which is what the code snippet and the shareable link use.
  function readActionRows(quiet) {
    const actions = [];
    for (const row of actionRows.querySelectorAll('.action-row')) {
      const type = row.querySelector('.action-type').value;
      const selector = row.querySelector('.action-selector').value.trim();
      const text = row.querySelector('.action-text').value;
      const amountRaw = row.querySelector('.action-amount').value;
      const amount = amountRaw === '' ? undefined : Number(amountRaw);
      if (type === 'wait') {
        actions.push({ type: 'wait', ms: amount === undefined ? 1000 : amount });
      } else if (type === 'scroll') {
        actions.push(amount === undefined ? { type: 'scroll' } : { type: 'scroll', amount });
      } else if (type === 'click' || type === 'type') {
        if (!selector) {
          if (!quiet) actionStatus.textContent = 'A click or type action needs the selector of its element.';
          return quiet ? undefined : null;
        }
        if (type === 'click') actions.push({ type: 'click', selector });
        else actions.push({ type: 'type', selector, text });
      }
    }
    if (!quiet) actionStatus.textContent = '';
    return actions.length > 0 ? actions : undefined;
  }

  function restoreActionRows(actions) {
    actionRows.replaceChildren();
    if (Array.isArray(actions)) {
      for (const action of actions) addActionRow(action);
    }
  }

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
        const item = el('li', failure.url + ': ' + failure.error);
        const note = failureNote(failure.error);
        if (note) item.append(Object.assign(el('span', note), { className: 'failure-note' }));
        list.append(item);
      }
      section.append(list);
    }
    if (results.pages.length === 0 && (!results.failures || results.failures.length === 0)) {
      section.append(el('p', 'The job finished with no pages and no failures.'));
    }
    output.append(section);
  }

  async function runJob(kind, body, controls, onPages) {
    const { button: jobButton, status: jobStatus, output: jobOutput } = controls;
    jobButton.disabled = true;
    jobOutput.replaceChildren();
    try {
      const { ok, data } = await postJson('/api/' + kind, body);
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(jobOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The job could not be started.');
        }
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
          if (onPages && results.pages && results.pages.length > 0) onPages();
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
      void refreshNavBadges();
    }
  }

  const crawlForm = document.getElementById('crawl-form');
  crawlForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const url = document.getElementById('crawl-url-input').value.trim();
    if (!url) { document.getElementById('crawl-status').textContent = 'Enter a site address first.'; return; }
    const goal = document.getElementById('crawl-goal').value.trim();
    const budgetTokens = Number(document.getElementById('crawl-budget-tokens').value);
    runJob('crawl', {
      url,
      maxPages: Number(document.getElementById('crawl-max-pages').value) || 10,
      maxDepth: Number(document.getElementById('crawl-max-depth').value) || 0,
      allowExternalLinks: document.getElementById('crawl-external').checked,
      ...(goal ? { goal } : {}),
      ...(document.getElementById('crawl-autotag').checked ? { autoTag: true } : {}),
      ...(Number.isFinite(budgetTokens) && budgetTokens > 0
        ? { budget: { maxTokens: Math.floor(budgetTokens) } }
        : {}),
    }, {
      button: document.getElementById('crawl-submit'),
      status: document.getElementById('crawl-status'),
      output: document.getElementById('crawl-output'),
    }, () => recordRecent(url, 'crawl'));
  });

  const batchForm = document.getElementById('batch-form');
  batchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const urls = document.getElementById('batch-urls-input').value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    if (urls.length === 0) { document.getElementById('batch-status').textContent = 'Enter at least one web page address first.'; return; }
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
    if (!url) { mapStatus.textContent = 'Enter a site address first.'; return; }
    mapButton.disabled = true;
    mapStatus.textContent = 'Reading the sitemap and walking the site...';
    mapOutput.replaceChildren();
    try {
      const { ok, data } = await postJson('/api/map', {
        url,
        limit: Number(document.getElementById('map-limit').value) || 1000,
      });
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(mapOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The map failed.');
        }
        mapStatus.textContent = '';
      } else {
        const section = el('section');
        section.className = 'result';
        section.append(el('h2', data.count + ' URLs found'));
        const mapLimit = Number(document.getElementById('map-limit').value) || 1000;
        const cutAtLimit = data.truncated && data.count >= mapLimit;
        const meta = el('p', data.fromSitemap + ' from the sitemap, ' + data.fromWalk + ' from walking links' + (cutAtLimit ? '. The list was cut at the limit.' : '.'));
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

  function renderExtractResult(data) {
    lastExtractResult = data;
    const section = el('section');
    section.className = 'result';
    section.append(el('h2', 'Extracted fields'));
    const meta = el('p',
      data.finalUrl + '  ·  Quality score ' + data.qualityScore + ' of 100' +
      (data.recipeUsed ? '  ·  A saved recipe for this site was used' : '') +
      (data.recipeHealed && data.recipeHealed.length > 0
        ? '  ·  Recipe healed for: ' + data.recipeHealed.join(', ')
        : '') +
      (data.schemaSource
        ? '  ·  Schema built by the ' + data.schemaSource + ' route' +
          (data.modelUsed ? ', model ' + data.modelUsed : '')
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
    return section;
  }

  const extractForm = document.getElementById('extract-form');
  extractForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const extractButton = document.getElementById('extract-submit');
    const extractStatus = document.getElementById('extract-status');
    const extractOutput = document.getElementById('extract-output');
    const url = document.getElementById('extract-url-input').value.trim();
    if (!url) { extractStatus.textContent = 'Enter a web page address first.'; return; }
    const fieldLines = document.getElementById('extract-fields-input').value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const fieldsMode = fieldLines.length > 0;
    let schema;
    if (!fieldsMode) {
      try {
        schema = JSON.parse(document.getElementById('extract-schema-input').value);
      } catch (error) {
        showError(extractOutput, 'SCHEMA', 'The schema is not valid JSON. Check the brackets and commas and try again.');
        return;
      }
    }
    if (fieldsMode && !(await gateAiAction())) return;
    extractButton.disabled = true;
    extractOutput.replaceChildren();
    try {
      // Picked fields first: their selectors are saved as the recipe
      // for this site, so the extraction below reads the values from
      // the elements that were picked.
      const picks = picksForSchema(schema);
      if (Object.keys(picks).length > 0) {
        extractStatus.textContent = 'Saving the picked selectors as the recipe for this site...';
        // Browser actions defined on the Scrape tab are saved with
        // the recipe, so an extraction for this site runs the same
        // steps that made the page readable when the fields were
        // picked.
        const currentActions = readActionRows(true);
        const saved = await postJson('/api/recipes', {
          url,
          fields: picks,
          ...(currentActions ? { actions: currentActions } : {}),
        });
        if (!saved.ok) {
          showError(extractOutput, saved.data.error ? saved.data.error.code : 'ERROR', saved.data.error ? saved.data.error.message : 'The picked selectors could not be saved.');
          extractStatus.textContent = '';
          return;
        }
      }
      extractStatus.textContent = 'Reading the page and extracting the fields...';
      const model = effectiveModel();
      const extractOptions = {
        ...(document.getElementById('extract-verify').checked
          ? { verifyVisually: true }
          : {}),
        ...(document.getElementById('extract-citations').checked
          ? { format: 'citations' }
          : {}),
        ...(document.getElementById('extract-embeddings').checked
          ? { includeEmbeddings: true }
          : {}),
      };
      const { ok, data } = await postJson('/api/extract', fieldsMode
        ? { url, fields: fieldLines, ...(model ? { model } : {}), ...extractOptions }
        : { url, schema, ...extractOptions });
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(extractOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The extraction failed.');
        }
        extractStatus.textContent = '';
      } else {
        extractOutput.append(renderExtractResult(data));
        extractOutput.scrollIntoView({ block: 'start' });
        if (fieldsMode && data.schemaSource === 'deterministic' &&
            configSummary && !configSummary.llm.configured) {
          extractStatus.textContent =
            'Done. No language model provider is configured on this server, so the deterministic route built the schema. Settings shows the provider state.';
        } else {
          extractStatus.textContent = 'Done.';
        }
      }
    } catch (error) {
      showError(extractOutput, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      extractStatus.textContent = '';
    } finally {
      extractButton.disabled = false;
    }
  });

  // Infer the schema from the page's own structured data and fill
  // the schema box with it. An AI-backed action: the first attempt
  // on a server with no provider configured shows the setup prompt.
  document.getElementById('infer-schema').addEventListener('click', async () => {
    const inferButton = document.getElementById('infer-schema');
    const extractStatus = document.getElementById('extract-status');
    const extractOutput = document.getElementById('extract-output');
    const url = document.getElementById('extract-url-input').value.trim();
    if (!url) {
      extractStatus.textContent = 'Enter the page address above first.';
      return;
    }
    if (!(await gateAiAction())) return;
    inferButton.disabled = true;
    extractStatus.textContent = 'Reading the page and inferring the schema...';
    try {
      const model = effectiveModel();
      const { ok, data } = await postJson('/api/infer-schema', {
        url,
        ...(model ? { model } : {}),
      });
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(extractOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The schema could not be inferred.');
        }
        extractStatus.textContent = '';
        return;
      }
      schemaTextarea.value = JSON.stringify(data.schema, null, 2);
      loadSchemaBuilderFromJson(false);
      extractStatus.textContent =
        'Schema inferred by the ' + data.schemaSource + ' route' +
        (data.model ? ', model ' + data.model : '') + '.';
    } catch (error) {
      showError(extractOutput, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      extractStatus.textContent = '';
    } finally {
      inferButton.disabled = false;
    }
  });

  // --- Schema builder ---------------------------------------------------

  const schemaTextarea = document.getElementById('extract-schema-input');
  const schemaBuilderRows = document.getElementById('schema-builder-rows');
  const schemaBuilderStatus = document.getElementById('schema-builder-status');
  let playgroundToolsReady = false;
  let schemaFields = [];
  // Picked fields from the page-pick mode, declared here because the
  // builder's pruning runs during setup, before the pick section
  // below: field name to CSS selector, and field name to a short
  // sample of the element's text.
  let pickedSelectors = {};
  let pickedSamples = {};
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
    wireDropdownLabel(label, control);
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

      const typeSelect = createDropdown({
        id: idBase + '-type',
        className: 'schema-field-type',
        options: [
          { value: 'string', label: 'Text (string)' },
          { value: 'number', label: 'Number' },
          { value: 'boolean', label: 'Yes or no (boolean)' },
          { value: 'array:string', label: 'List of text' },
          { value: 'array:number', label: 'List of numbers' },
          { value: 'array:boolean', label: 'List of yes-or-no values' },
          { value: 'object', label: 'Nested fields (object)' },
        ],
        value: field.typeValue,
      });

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
    prunePicks();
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
      prunePicks();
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

  // --- Page-pick mode -----------------------------------------------------

  // A pick lives only while its field is in the schema builder under
  // the same name: renaming or removing the field drops the pick, and
  // the status line says so. The state itself is declared with the
  // schema builder above.
  const pickFrame = document.getElementById('pick-frame');
  const pickStatus = document.getElementById('pick-status');
  const pickList = document.getElementById('pick-list');
  const pickClearButton = document.getElementById('pick-clear');
  let pickLoadCount = 0;
  let pickHighlighted = null;

  function renderPickList() {
    pickList.replaceChildren();
    for (const [name, selector] of Object.entries(pickedSelectors)) {
      const sample = pickedSamples[name] ? ' (' + pickedSamples[name] + ')' : '';
      pickList.append(el('li', name + ' -> ' + selector + sample));
    }
    pickClearButton.hidden = Object.keys(pickedSelectors).length === 0;
  }

  function prunePicks() {
    if (Object.keys(pickedSelectors).length === 0) return;
    const names = new Set(schemaFields.map((field) => field.name));
    const dropped = [];
    for (const name of Object.keys(pickedSelectors)) {
      if (!names.has(name)) {
        delete pickedSelectors[name];
        delete pickedSamples[name];
        dropped.push(name);
      }
    }
    if (dropped.length > 0) {
      pickStatus.textContent =
        'The picked field ' + dropped.join(', ') + ' was renamed or removed in the builder, so its selector was dropped.';
      renderPickList();
    }
  }

  function picksForSchema(schema) {
    const picks = {};
    if (!schema || typeof schema !== 'object' || !schema.fields) return picks;
    for (const [name, selector] of Object.entries(pickedSelectors)) {
      if (Object.prototype.hasOwnProperty.call(schema.fields, name)) picks[name] = selector;
    }
    return picks;
  }

  pickClearButton.addEventListener('click', () => {
    pickedSelectors = {};
    pickedSamples = {};
    renderPickList();
    pickStatus.textContent = 'The picked fields were cleared. The schema fields themselves are unchanged.';
  });

  function cssEscapePart(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, (character) => '\\' + character);
  }

  // A selector for one element, built the way the server builds them
  // for recipes: a unique id on its own when there is one, otherwise a
  // path of tag, classes and position among same-tag siblings, checked
  // against the document at each step until it names one element.
  function uniqueSelector(doc, element) {
    if (element.id && doc.querySelectorAll('#' + cssEscapePart(element.id)).length === 1) {
      return '#' + cssEscapePart(element.id);
    }
    const path = [];
    let node = element;
    while (node && node !== doc.body && node.nodeType === 1) {
      let segment = node.tagName.toLowerCase();
      const classes = Array.from(node.classList || []).filter((name) =>
        /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name),
      );
      if (classes.length > 0) {
        segment += classes.map((name) => '.' + cssEscapePart(name)).join('');
      }
      const parent = node.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((sibling) => sibling.tagName === node.tagName);
        if (sameTag.length > 1) segment += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      path.unshift(segment);
      const selector = path.join(' > ');
      if (doc.querySelectorAll(selector).length === 1) return selector;
      node = node.parentElement;
    }
    return path.join(' > ');
  }

  function pickFieldName(element) {
    const clean = (raw) =>
      String(raw || '')
        .trim()
        .replace(/[^A-Za-z0-9_-]+/g, '_')
        .replace(/^[^A-Za-z_]+/, '');
    let name = clean(element.id) || clean(element.getAttribute && element.getAttribute('itemprop'));
    if (!name) {
      const classes = Array.from(element.classList || []);
      for (const candidate of classes) {
        if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(candidate)) {
          name = candidate;
          break;
        }
      }
    }
    if (!name) {
      // The text just before the element, when it ends in a colon,
      // reads as the field's label: "Price: 129.95" names price.
      const parent = element.parentElement;
      if (parent) {
        const before = (parent.textContent || '').split(element.textContent || '')[0] || '';
        const match = /([A-Za-z][A-Za-z ]{0,30}):\s*$/.exec(before.trimEnd() + '');
        if (match) name = clean(match[1].trim().replace(/ +/g, '_')).toLowerCase();
      }
    }
    if (!name) name = 'field';
    return name;
  }

  function pickFieldType(element) {
    const text = (element.textContent || '').trim();
    if (/^(true|false|yes|no|in stock|out of stock|available|sold out)$/i.test(text)) return 'boolean';
    const numeric = text.replace(/[£$€¥,\s]/g, '');
    if (numeric !== '' && /^-?\d+(\.\d+)?$/.test(numeric)) return 'number';
    return 'string';
  }

  function pickElement(element) {
    const doc = pickFrame.contentDocument;
    if (!doc || !element || element.nodeType !== 1) return;
    if (element === doc.documentElement || element === doc.body) return;
    const selector = uniqueSelector(doc, element);
    let name = pickFieldName(element);
    // A name the builder already has is the field this pick belongs
    // to. A name already picked for a different element needs its
    // own field, so it takes the next free numbered name.
    if (pickedSelectors[name] && pickedSelectors[name] !== selector) {
      const taken = new Set(schemaFields.map((field) => field.name));
      let number = 2;
      while (taken.has(name + number)) number += 1;
      name = name + number;
    }
    const sample = (element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (pickedSelectors[name] === selector) {
      pickStatus.textContent = 'That element is already the field ' + name + '.';
      return;
    }
    if (!schemaFields.some((field) => field.name === name)) {
      schemaFields.push({
        name,
        typeValue: pickFieldType(element),
        description: '',
        fields: undefined,
      });
      renderSchemaBuilder();
      updateSchemaFromBuilder();
    }
    pickedSelectors[name] = selector;
    pickedSamples[name] = sample;
    renderPickList();
    pickStatus.textContent =
      'Added the field ' + name + ' from the element ' + selector + '. Run the extraction to read its value.';
  }

  function wirePickDocument() {
    const doc = pickFrame.contentDocument;
    if (!doc || pickFrame.dataset.wiredFor === String(pickLoadCount)) return;
    pickFrame.dataset.wiredFor = String(pickLoadCount);
    doc.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      pickElement(event.target);
    }, true);
    doc.addEventListener('mouseover', (event) => {
      if (pickHighlighted && pickHighlighted !== event.target) {
        pickHighlighted.style.outline = '';
        pickHighlighted = null;
      }
      if (event.target && event.target.nodeType === 1 && event.target !== doc.documentElement && event.target !== doc.body) {
        pickHighlighted = event.target;
        pickHighlighted.style.outline = '2px solid #b3541e';
      }
    }, true);
  }

  pickFrame.addEventListener('load', wirePickDocument);

  document.getElementById('pick-load').addEventListener('click', async () => {
    const url = document.getElementById('extract-url-input').value.trim();
    if (!url) {
      pickStatus.textContent = 'Enter the page address above first.';
      return;
    }
    pickStatus.textContent = 'Fetching the page for picking...';
    try {
      const { ok, data } = await postJson('/api/pick/preview', { url });
      if (!ok) {
        pickStatus.textContent = data.error ? data.error.message : 'The page could not be loaded for picking.';
        return;
      }
      pickLoadCount += 1;
      pickFrame.hidden = false;
      pickFrame.srcdoc = data.html;
      pickStatus.textContent =
        'Showing ' + data.finalUrl + '. Click an element to add it as a field.';
    } catch (error) {
      pickStatus.textContent = 'The request did not reach the server. Check that PageGlean is running and try again.';
    }
  });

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
      table.className = 'receipt endpoints data-table';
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
        method.dataset.label = 'Method';
        const path = el('td');
        path.className = 'path';
        path.dataset.label = 'Path';
        // A break opportunity after each slash, so a long path wraps
        // at its slashes instead of mid-word.
        rowData.path.split('/').forEach((segment, index) => {
          if (index > 0) {
            path.append('/');
            path.append(document.createElement('wbr'));
          }
          path.append(segment);
        });
        const summary = el('td', rowData.summary);
        summary.dataset.label = 'What it does';
        row.append(method, path, summary);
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
    scrape: ['url-input', 'scrape-target', 'scrape-remove'],
    crawl: ['crawl-url-input', 'crawl-max-pages', 'crawl-max-depth', 'crawl-goal', 'crawl-budget-tokens'],
    map: ['map-url-input', 'map-limit'],
    batch: ['batch-urls-input'],
    extract: ['extract-url-input', 'extract-schema-input', 'extract-fields-input'],
    endpoints: [],
    keys: ['key-name-input', 'key-rate-input', 'key-quota-input'],
    settings: [],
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
    const view = currentView();
    if (view === 'jobs') return { method: 'GET', path: '/api/jobs' };
    if (view === 'library') return { method: 'GET', path: '/api/snapshots' };
    if (view === 'monitors') return { method: 'GET', path: '/api/monitors' };
    if (view === 'schedules') return { method: 'GET', path: '/api/schedules' };
    if (view === 'scrape') {
      const actions = readActionRows(true);
      return {
        method: 'POST',
        path: '/api/scrape',
        body: scrapeRequestBody(controlValue('url-input').trim() || 'https://example.com/article', actions),
      };
    }
    if (view === 'crawl') {
      return {
        method: 'POST',
        path: '/api/crawl',
        body: {
          url: controlValue('crawl-url-input').trim() || 'https://example.com/',
          maxPages: numberValue('crawl-max-pages', 10),
          maxDepth: numberValue('crawl-max-depth', 2),
          allowExternalLinks: document.getElementById('crawl-external').checked,
          ...(controlValue('crawl-goal').trim()
            ? { goal: controlValue('crawl-goal').trim() }
            : {}),
          ...(document.getElementById('crawl-autotag').checked ? { autoTag: true } : {}),
          ...(numberValue('crawl-budget-tokens', 0) > 0
            ? { budget: { maxTokens: Math.floor(numberValue('crawl-budget-tokens', 0)) } }
            : {}),
        },
      };
    }
    if (view === 'map') {
      return {
        method: 'POST',
        path: '/api/map',
        body: { url: controlValue('map-url-input').trim() || 'https://example.com/', limit: numberValue('map-limit', 1000) },
      };
    }
    if (view === 'batch') {
      const urls = controlValue('batch-urls-input')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      return { method: 'POST', path: '/api/batch', body: { urls: urls.length > 0 ? urls : ['https://example.com/one', 'https://example.com/two'] } };
    }
    if (view === 'extract') {
      const fields = controlValue('extract-fields-input')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      if (fields.length > 0) {
        const model = effectiveModel();
        return {
          method: 'POST',
          path: '/api/extract',
          body: {
            url: controlValue('extract-url-input').trim() || 'https://example.com/product',
            fields,
            ...(model ? { model } : {}),
          },
        };
      }
      let schema;
      try {
        schema = JSON.parse(controlValue('extract-schema-input'));
      } catch (error) {
        schema = controlValue('extract-schema-input');
      }
      return {
        method: 'POST',
        path: '/api/extract',
        body: { url: controlValue('extract-url-input').trim() || 'https://example.com/product', schema },
      };
    }
    if (view === 'endpoints') return { method: 'GET', path: '/api/openapi.json' };
    if (view === 'settings') return { method: 'GET', path: '/api/config/summary' };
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

  // The top bar's breadcrumb names where the reader is, and the
  // endpoint the current view works with, read from the same
  // request the code box shows.
  const crumbSectionNames = {
    play: 'Play', jobs: 'Jobs', library: 'Library', monitors: 'Monitors',
    schedules: 'Schedules', keys: 'Keys', endpoints: 'Endpoints', settings: 'Settings',
  };

  function updateCrumb(request) {
    const inPlay = activeSection === 'play';
    document.getElementById('crumb-section').textContent =
      inPlay ? 'Play' : crumbSectionNames[activeSection];
    document.getElementById('crumb-sep').hidden = !inPlay;
    const view = document.getElementById('crumb-view');
    view.hidden = !inPlay;
    if (inPlay) view.textContent = playHeads[activeTab][0];
    document.getElementById('crumb-endpoint').textContent =
      request ? request.method + ' ' + request.path : '';
  }

  function updateSnippet() {
    const request = playgroundRequest();
    updateCrumb(request);
    if (snippetLanguage.value === 'javascript') snippetOutput.value = javascriptSnippet(request);
    else if (snippetLanguage.value === 'python') snippetOutput.value = pythonSnippet(request);
    else snippetOutput.value = curlSnippet(request);
    // The box is sized to the code it holds, so a short request does
    // not leave a tall empty box and a long one is not cramped.
    const lines = snippetOutput.value.split('\n').length;
    snippetOutput.rows = Math.min(18, Math.max(4, lines));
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
    const view = currentView();
    const values = {};
    for (const id of stateTextIds[view] || []) values[id] = controlValue(id);
    if (view === 'crawl') {
      values['crawl-external'] = document.getElementById('crawl-external').checked;
      values['crawl-autotag'] = document.getElementById('crawl-autotag').checked;
    }
    if (view === 'scrape') {
      values['scrape-preset'] = document.getElementById('scrape-preset').value;
      for (const id of ['scrape-transcribe', 'scrape-citations', 'scrape-privacy',
        'scrape-embeddings', 'scrape-screenshot', 'scrape-fit']) {
        values[id] = document.getElementById(id).checked;
      }
      values.actions = JSON.stringify(readActionRows(true) || []);
    }
    if (view === 'keys') {
      values.scopes = [];
      for (const box of document.querySelectorAll('input[name="scopes"]:checked')) values.scopes.push(box.value);
    }
    const state = { v: 1, tab: view, values };
    // A result reference: when the view is showing a result that was
    // stored as a snapshot, the link carries that snapshot's ID, so
    // opening the link shows the stored result again. Only the ID
    // travels; keys and tokens never do.
    if (view === 'scrape' && lastScrapeResult && lastScrapeResult.snapshotId) {
      state.snapshotId = lastScrapeResult.snapshotId;
    }
    if (view === 'extract' && lastExtractResult && lastExtractResult.snapshotId) {
      state.snapshotId = lastExtractResult.snapshotId;
    }
    return state;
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
    const state = capturePlaygroundState();
    const encoded = encodePlaygroundState(state);
    const url = new URL(window.location.href);
    url.hash = 'playground=' + encoded;
    shareLinkOutput.value = url.toString();
    history.replaceState(null, '', url);
    shareLinkIsCurrent = true;
    shareStatus.textContent =
      'The link is in the address bar and the box below. It holds the tab and form values' +
      (state.snapshotId ? ', and a reference to the stored result on screen.' : '.');
    shareLinkOutput.select();
  });

  // Shows a stored snapshot as the scrape tab's result, for a
  // shareable link that carried a result reference. The stored text
  // is shown as it was archived; the page is not fetched again, and
  // the view says so.
  function showStoredScrape(snapshot) {
    lastScrapeResult = { snapshotId: snapshot.id };
    output.replaceChildren();
    const section = el('section');
    section.className = 'result';
    section.append(el('h2', 'Stored result'));
    const meta = el('p', snapshot.url + '  ·  HTTP ' + snapshot.status + '  ·  Fetched ' + snapshot.fetchedAt);
    meta.className = 'page-meta';
    section.append(meta);
    const table = el('table');
    table.className = 'receipt';
    const body = document.createElement('tbody');
    body.append(
      receiptRow('Engine', snapshot.engine === 'browser' ? 'Browser (page rendered first)' : 'Fetch (plain HTTP)'),
      receiptRow('Quality score', snapshot.qualityScore + ' of 100'),
    );
    table.append(body);
    section.append(table);
    const note = el('div');
    note.className = 'warnings';
    note.append(el('p', 'This result was restored from the shareable link. It shows the stored snapshot; the page was not fetched again. Run the scrape to read the page as it stands now.'));
    section.append(note);
    const pre = el('pre', snapshot.markdown || '(no content extracted)');
    pre.className = 'markdown';
    section.append(pre);
    output.append(section);
  }

  async function restoreLinkedResult(state) {
    if (typeof state.snapshotId !== 'string' || state.snapshotId === '') return;
    if (state.tab === 'scrape') {
      const { ok, data } = await getJson('/api/snapshots/' + encodeURIComponent(state.snapshotId));
      if (ok) {
        showStoredScrape(data);
        shareStatus.textContent = 'The form and the stored result it points at were restored from the shareable link.';
      } else {
        shareStatus.textContent = 'The form was restored from the shareable link. The stored result it points at could not be read; it may have been cleared from the archive.';
      }
      return;
    }
    if (state.tab === 'extract') {
      let schema;
      try {
        schema = JSON.parse(document.getElementById('extract-schema-input').value);
      } catch (error) {
        return;
      }
      const extractStatus = document.getElementById('extract-status');
      const extractOutput = document.getElementById('extract-output');
      const { ok, data } = await postJson(
        '/api/snapshots/' + encodeURIComponent(state.snapshotId) + '/reextract',
        { schema },
      );
      if (ok) {
        extractOutput.replaceChildren();
        extractOutput.append(renderExtractResult(data));
        extractStatus.textContent = 'Restored from the shareable link: the extraction was run again over the stored snapshot it points at.';
        shareStatus.textContent = 'The form and the stored result it points at were restored from the shareable link.';
      } else {
        shareStatus.textContent = 'The form was restored from the shareable link. The stored snapshot it points at could not be read; it may have been cleared from the archive.';
      }
    }
  }

  function restorePlaygroundState() {
    if (!window.location.hash.startsWith('#playground=')) return;
    try {
      const state = decodePlaygroundState(window.location.hash.slice('#playground='.length));
      if (!state || state.v !== 1 || !views.includes(state.tab) || !state.values) return;
      for (const id of stateTextIds[state.tab] || []) {
        if (typeof state.values[id] === 'string') document.getElementById(id).value = state.values[id];
      }
      if (state.tab === 'crawl') {
        if (typeof state.values['crawl-external'] === 'boolean') {
          document.getElementById('crawl-external').checked = state.values['crawl-external'];
        }
        if (typeof state.values['crawl-autotag'] === 'boolean') {
          document.getElementById('crawl-autotag').checked = state.values['crawl-autotag'];
        }
      }
      if (state.tab === 'scrape') {
        if (typeof state.values['scrape-preset'] === 'string') {
          document.getElementById('scrape-preset').value = state.values['scrape-preset'];
        }
        for (const id of ['scrape-transcribe', 'scrape-citations', 'scrape-privacy',
          'scrape-embeddings', 'scrape-screenshot', 'scrape-fit']) {
          if (typeof state.values[id] === 'boolean') {
            document.getElementById(id).checked = state.values[id];
          }
        }
        if (typeof state.values.actions === 'string') {
          try {
            restoreActionRows(JSON.parse(state.values.actions));
          } catch (error) {
            // A link with unreadable actions still restores the rest.
          }
        }
      }
      if (state.tab === 'keys' && Array.isArray(state.values.scopes)) {
        for (const box of document.querySelectorAll('input[name="scopes"]')) {
          box.checked = state.values.scopes.includes(box.value);
        }
      }
      if (state.tab === 'extract') loadSchemaBuilderFromJson(false);
      if (playModes.includes(state.tab)) {
        activateSection('play');
        activateTab(state.tab);
      } else {
        activateSection(state.tab);
      }
      shareStatus.textContent = 'The view and form values were restored from the shareable link.';
      void restoreLinkedResult(state);
    } catch (error) {
      shareStatus.textContent = 'The shareable link in the address bar could not be read, so the playground was left as it opened.';
    }
  }

  // A shareable link pasted into an already open tab only changes
  // the hash; restore from it then too, not only on first load.
  window.addEventListener('hashchange', () => {
    if (window.location.hash.startsWith('#playground=')) {
      document.getElementById('tour').hidden = true;
      restorePlaygroundState();
      refreshPlaygroundTools();
    }
  });

  // --- Data sections: Jobs, Library, Monitors, Schedules ------------------
  //
  // Each section reads live server data when opened, and shows a
  // loading line first, a plain empty state when there is nothing,
  // and the shared error presentation when the read fails. Actions
  // confirm their outcome on the section's status line and reload
  // the list, so nothing ends in a dead end.

  function dataTable(headers, rows) {
    // The wrapper scrolls sideways on narrow screens, so a wide
    // table never pushes the page itself sideways.
    const scroll = el('div');
    scroll.className = 'table-scroll';
    const table = el('table');
    table.className = 'receipt data-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const label of headers) headRow.append(el('th', label));
    head.append(headRow);
    table.append(head);
    const body = document.createElement('tbody');
    for (const cells of rows) {
      const row = document.createElement('tr');
      cells.forEach((cell, index) => {
        // The column name rides on the cell so the stacked narrow
        // layout can label each value without the header row.
        const td = cell instanceof Node ? cell : el('td', String(cell));
        td.dataset.label = headers[index] || '';
        row.append(td);
      });
      body.append(row);
    }
    table.append(body);
    scroll.append(table);
    return scroll;
  }

  function actionCell(buttons) {
    const cell = el('td');
    cell.className = 'data-actions';
    for (const button of buttons) cell.append(button);
    return cell;
  }

  function smallButton(text, onClick) {
    const button = el('button', text);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  function emptyState(output, message, goText, go) {
    output.replaceChildren();
    const box = el('div');
    box.className = 'warnings';
    box.append(el('p', message));
    const button = el('button', goText);
    button.type = 'button';
    button.addEventListener('click', go);
    box.append(button);
    output.append(box);
  }

  function everyText(intervalMs) {
    const minutes = Math.round(intervalMs / 60000);
    if (minutes < 60) return minutes + (minutes === 1 ? ' minute' : ' minutes');
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours < 24) {
      let text = hours + (hours === 1 ? ' hour' : ' hours');
      if (rest > 0) text += ' ' + rest + (rest === 1 ? ' minute' : ' minutes');
      return text;
    }
    const days = Math.floor(hours / 24);
    const dayRest = hours % 24;
    let text = days + (days === 1 ? ' day' : ' days');
    if (dayRest > 0) text += ' ' + dayRest + (dayRest === 1 ? ' hour' : ' hours');
    if (rest > 0) text += ' ' + rest + (rest === 1 ? ' minute' : ' minutes');
    return text;
  }

  function whenText(iso) {
    if (!iso) return 'never';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString();
  }

  // Jobs -----------------------------------------------------------------

  let jobsTimer = null;

  async function loadJobs() {
    const status = document.getElementById('jobs-status');
    const output = document.getElementById('jobs-output');
    status.textContent = 'Reading jobs...';
    try {
      const { ok, data } = await getJson('/api/jobs');
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(output, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The jobs could not be read.');
        }
        status.textContent = '';
        return;
      }
      renderJobs(data.jobs || []);
      setNavBadge('jobs', data.count || 0);
      status.textContent = data.count === 0 ? '' : data.count + (data.count === 1 ? ' job.' : ' jobs.');
      if (jobsTimer) {
        clearTimeout(jobsTimer);
        jobsTimer = null;
      }
      const anyActive = (data.jobs || []).some((job) => job.status === 'queued' || job.status === 'running');
      if (anyActive && activeSection === 'jobs') {
        jobsTimer = setTimeout(() => void loadJobs(), 3000);
      }
    } catch (error) {
      showError(output, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    }
  }

  function renderJobs(jobs) {
    const output = document.getElementById('jobs-output');
    const status = document.getElementById('jobs-status');
    output.replaceChildren();
    if (jobs.length === 0) {
      emptyState(output, 'No jobs yet. Start a crawl or a batch in Play and it will appear here.', 'Go to Play', () => activateSection('play'));
      return;
    }
    const rows = jobs.map((job) => {
      const buttons = [smallButton('View results', () => void loadJobDetail(job))];
      if (job.status === 'queued' || job.status === 'running') {
        buttons.push(smallButton('Cancel', async () => {
          const { ok } = await deleteJson('/api/' + job.kind + '/' + job.id);
          const message = ok
            ? 'Cancellation requested for the ' + job.kind + ' job. It stops at the next page boundary.'
            : 'The cancellation could not be sent.';
          await loadJobs();
          status.textContent = message;
        }));
      }
      return [
        job.kind,
        job.kind === 'batch'
          ? job.progress.discovered + (job.progress.discovered === 1 ? ' address' : ' addresses')
          : job.seedUrl || '(list of addresses)',
        job.status,
        job.progress.completed + ' of ' + job.progress.discovered + ' pages',
        whenText(job.createdAt),
        actionCell(buttons),
      ];
    });
    output.append(dataTable(['Kind', 'Address', 'Status', 'Progress', 'Started', 'Actions'], rows));
  }

  async function loadJobDetail(job) {
    const detail = document.getElementById('job-detail');
    const status = document.getElementById('jobs-status');
    status.textContent = 'Reading the results of the ' + job.kind + ' job...';
    const { ok, data } = await getJson('/api/' + job.kind + '/' + job.id + '/results');
    if (!ok) {
      if (!authPromptTook(data)) {
        showError(detail, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The job results could not be read.');
      }
      status.textContent = '';
      return;
    }
    const heading = el('h3', 'Results: ' + job.kind + ' of ' + (job.kind === 'batch' ? 'a list of addresses' : job.seedUrl || 'a list of addresses'));
    detail.replaceChildren();
    detail.append(heading);
    const holder = el('div');
    detail.append(holder);
    showJobResults(holder, data);
    (detail.querySelector('h3') || detail).scrollIntoView({ block: 'start' });
    status.textContent = 'Job ' + data.status + '.' + (data.note ? ' ' + data.note : '');
  }

  document.getElementById('jobs-refresh').addEventListener('click', () => void loadJobs());

  // Library ---------------------------------------------------------------

  async function loadLibrary() {
    const status = document.getElementById('library-status');
    const output = document.getElementById('library-output');
    status.textContent = 'Reading the archive...';
    try {
      const { ok, data } = await getJson('/api/snapshots?limit=100');
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(output, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The archive could not be read.');
        }
        status.textContent = '';
        return;
      }
      const snapshots = data.snapshots || [];
      output.replaceChildren();
      if (snapshots.length === 0) {
        emptyState(output, 'The archive is empty. Scrape a page in Play and, with the archive on, it will be kept here.', 'Go to Play', () => activateSection('play'));
      } else {
        const rows = snapshots.map((snapshot) => [
          snapshot.url,
          whenText(snapshot.fetchedAt),
          snapshot.engine,
          snapshot.qualityScore + ' of 100',
          actionCell([smallButton('View', () => void loadSnapshotDetail(snapshot))]),
        ]);
        output.append(dataTable(['Address', 'Fetched', 'Engine', 'Quality', 'Actions'], rows));
      }
      status.textContent = data.count === 0
        ? ''
        : data.count + (data.count === 1 ? ' snapshot' : ' snapshots') +
          ', ' + Math.round((data.bytesUsed || 0) / 1024) + ' KB of ' +
          Math.round((data.bytesCap || 0) / 1024 / 1024) + ' MB kept.';
    } catch (error) {
      showError(output, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    }
  }

  async function loadSnapshotDetail(snapshot) {
    const detail = document.getElementById('library-detail');
    const status = document.getElementById('library-status');
    status.textContent = 'Reading the stored snapshot...';
    const { ok, data } = await getJson('/api/snapshots/' + encodeURIComponent(snapshot.id));
    if (!ok) {
      if (!authPromptTook(data)) {
        showError(detail, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The snapshot could not be read.');
      }
      status.textContent = '';
      return;
    }
    detail.replaceChildren();
    detail.append(el('h3', data.url));
    const meta = el('p', 'Fetched ' + whenText(data.fetchedAt) + '  ·  HTTP ' + data.status + '  ·  Quality score ' + data.qualityScore + ' of 100');
    meta.className = 'page-meta';
    detail.append(meta);
    const pre = el('pre', data.markdown || '(no content extracted)');
    pre.className = 'markdown';
    detail.append(pre);
    const htmlButton = smallButton('View the stored HTML', async () => {
      htmlButton.disabled = true;
      try {
        const response = await fetch('/api/snapshots/' + encodeURIComponent(snapshot.id) + '/html', { headers: authHeaders() });
        const text = await response.text();
        const htmlPre = el('pre', text);
        htmlPre.className = 'markdown';
        const htmlHeading = el('h3', 'Stored HTML');
        detail.append(htmlHeading, htmlPre);
        htmlHeading.scrollIntoView({ block: 'start' });
        htmlButton.textContent = 'Stored HTML shown below';
      } catch (error) {
        status.textContent = 'The stored HTML could not be read.';
        htmlButton.disabled = false;
      }
    });
    detail.append(htmlButton);
    (detail.querySelector('h3') || detail).scrollIntoView({ block: 'start' });
    status.textContent = 'Showing the stored snapshot.';
  }

  document.getElementById('library-refresh').addEventListener('click', () => void loadLibrary());

  // Monitors ---------------------------------------------------------------

  async function loadMonitors() {
    const status = document.getElementById('monitors-status');
    const output = document.getElementById('monitors-output');
    status.textContent = 'Reading monitors...';
    try {
      const { ok, data } = await getJson('/api/monitors');
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(output, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The monitors could not be read.');
        }
        status.textContent = '';
        return;
      }
      const monitors = data.monitors || [];
      setNavBadge('monitors', monitors.length);
      output.replaceChildren();
      if (monitors.length === 0) {
        emptyState(output, 'No monitors yet. Add the first one with the form above.', 'Add the first monitor above', () => document.getElementById('monitor-url-input').focus());
      } else {
        const rows = monitors.map((monitor) => [
          monitor.url,
          'every ' + everyText(monitor.intervalMs),
          String(monitor.checks),
          whenText(monitor.lastCheckedAt),
          actionCell([
            smallButton('Check now', () => void checkMonitor(monitor)),
            smallButton('Changes', () => void loadMonitorChanges(monitor)),
            smallButton('Delete', () => void deleteMonitor(monitor)),
          ]),
        ]);
        output.append(dataTable(['Address', 'Check interval', 'Times checked', 'Last checked', 'Actions'], rows));
      }
      status.textContent = monitors.length === 0 ? '' : monitors.length + (monitors.length === 1 ? ' monitor.' : ' monitors.');
    } catch (error) {
      showError(output, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    }
  }

  function changeSummary(change) {
    if (change.baseline) return 'First check: the baseline was recorded, so there is nothing to compare yet.';
    if (!change.changed) return 'No change in the cleaned markdown.';
    const parts = [];
    if (change.titleChanged) parts.push('the title changed');
    if (change.headingsAdded && change.headingsAdded.length > 0) parts.push(change.headingsAdded.length + ' heading(s) added');
    if (change.headingsRemoved && change.headingsRemoved.length > 0) parts.push(change.headingsRemoved.length + ' heading(s) removed');
    if (change.paragraphsAdded) parts.push(change.paragraphsAdded + ' paragraph(s) added');
    if (change.paragraphsRemoved) parts.push(change.paragraphsRemoved + ' paragraph(s) removed');
    if (change.paragraphsChanged) parts.push(change.paragraphsChanged + ' paragraph(s) changed');
    return 'Changed: ' + (parts.length > 0 ? parts.join(', ') : 'the content changed') + '.';
  }

  async function checkMonitor(monitor) {
    const status = document.getElementById('monitors-status');
    status.textContent = 'Checking ' + monitor.url + '...';
    const { ok, data } = await postJson('/api/monitors/' + monitor.id + '/check', {});
    if (!ok) {
      if (!authPromptTook(data)) {
        showError(document.getElementById('monitors-output'), data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The check failed.');
      }
      status.textContent = '';
      return;
    }
    await loadMonitors();
    status.textContent = 'Check finished for ' + monitor.url + '. ' + changeSummary(data.change || {});
  }

  async function loadMonitorChanges(monitor) {
    const detail = document.getElementById('monitor-detail');
    const status = document.getElementById('monitors-status');
    status.textContent = 'Reading the changes for ' + monitor.url + '...';
    const { ok, data } = await getJson('/api/monitors/' + monitor.id + '/changes');
    if (!ok) {
      if (!authPromptTook(data)) {
        showError(detail, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The changes could not be read.');
      }
      status.textContent = '';
      return;
    }
    detail.replaceChildren();
    detail.append(el('h3', 'Changes: ' + monitor.url));
    const changes = data.changes || [];
    if (changes.length === 0) {
      detail.append(el('p', 'No checks recorded yet. Run a check and it will be listed here.'));
    } else {
      const list = el('ul');
      list.className = 'url-list';
      for (const change of changes) {
        list.append(el('li', whenText(change.checkedAt) + ': ' + changeSummary(change)));
      }
      detail.append(list);
    }
    (detail.querySelector('h3') || detail).scrollIntoView({ block: 'start' });
    status.textContent = changes.length + (changes.length === 1 ? ' check recorded.' : ' checks recorded.');
  }

  async function deleteMonitor(monitor) {
    const status = document.getElementById('monitors-status');
    const { ok, data } = await deleteJson('/api/monitors/' + monitor.id);
    const cascaded = ok && data && data.schedulesDeleted > 0
      ? ' Its ' + data.schedulesDeleted + (data.schedulesDeleted === 1 ? ' schedule was' : ' schedules were') + ' deleted with it.'
      : '';
    const message = ok
      ? 'The monitor for ' + monitor.url + ' was deleted.' + cascaded
      : 'The monitor could not be deleted.';
    await loadMonitors();
    status.textContent = message;
  }

  document.getElementById('monitor-create-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = document.getElementById('monitors-status');
    const url = document.getElementById('monitor-url-input').value.trim();
    const minutes = Number(document.getElementById('monitor-interval-input').value) || 60;
    if (!url) { status.textContent = 'Enter a page address first.'; return; }
    const { ok, data } = await postJson('/api/monitors', { url, intervalMs: minutes * 60000 });
    if (!ok) {
      if (!authPromptTook(data)) {
        showError(document.getElementById('monitors-output'), data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The monitor could not be created.');
      }
      status.textContent = '';
      return;
    }
    document.getElementById('monitor-url-input').value = '';
    await loadMonitors();
    status.textContent = 'Now watching ' + url + ', checked every ' + everyText(minutes * 60000) + '.';
  });

  // Schedules --------------------------------------------------------------

  async function loadSchedules() {
    const status = document.getElementById('schedules-status');
    const output = document.getElementById('schedules-output');
    status.textContent = 'Reading schedules...';
    try {
      const { ok, data } = await getJson('/api/schedules');
      if (!ok) {
        if (!authPromptTook(data)) {
          showError(output, data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The schedules could not be read.');
        }
        status.textContent = '';
        return;
      }
      const schedules = data.schedules || [];
      output.replaceChildren();
      if (schedules.length === 0) {
        emptyState(output, 'No schedules yet. Add the first one with the form above.', 'Add the first schedule above', () => document.getElementById('schedule-url-input').focus());
      } else {
        const rows = schedules.map((schedule) => [
          schedule.kind,
          schedule.url,
          'every ' + everyText(schedule.intervalMs),
          String(schedule.runs),
          whenText(schedule.lastRunAt),
          schedule.lastDigest || 'none yet',
          actionCell([
            smallButton('Run now', () => void runSchedule(schedule)),
            smallButton('Delete', () => void deleteSchedule(schedule)),
          ]),
        ]);
        output.append(dataTable(['Kind', 'Address', 'Runs every', 'Runs', 'Last run', 'Last digest', 'Actions'], rows));
      }
      status.textContent = schedules.length === 0 ? '' : schedules.length + (schedules.length === 1 ? ' schedule.' : ' schedules.');
      void fillScheduleMonitors();
    } catch (error) {
      showError(output, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    }
  }

  async function fillScheduleMonitors() {
    const select = document.getElementById('schedule-monitor-input');
    const { ok, data } = await getJson('/api/monitors');
    if (!ok) return;
    const current = select.value;
    const monitors = data.monitors || [];
    select.setOptions(
      [
        { value: '', label: 'No monitor chosen' },
        ...monitors.map((monitor) => ({ value: monitor.id, label: monitor.url })),
      ],
      monitors.some((monitor) => monitor.id === current) ? current : '',
    );
  }

  async function runSchedule(schedule) {
    const status = document.getElementById('schedules-status');
    status.textContent = 'Running the ' + schedule.kind + ' schedule for ' + schedule.url + '...';
    const { ok, data } = await postJson('/api/schedules/' + schedule.id + '/run', {});
    const message = ok
      ? 'The schedule ran. ' + (data && data.schedule && data.schedule.lastDigest ? 'Digest: ' + data.schedule.lastDigest : 'The list below shows the new state.')
      : 'The schedule could not be run.';
    await loadSchedules();
    status.textContent = message;
  }

  async function deleteSchedule(schedule) {
    const status = document.getElementById('schedules-status');
    const { ok } = await deleteJson('/api/schedules/' + schedule.id);
    const message = ok
      ? 'The ' + schedule.kind + ' schedule for ' + schedule.url + ' was deleted.'
      : 'The schedule could not be deleted.';
    await loadSchedules();
    status.textContent = message;
  }

  function syncScheduleKind() {
    const kind = document.getElementById('schedule-kind-input').value;
    document.getElementById('schedule-url-input').disabled = kind !== 'crawl';
    document.getElementById('schedule-monitor-input').disabled = kind !== 'monitor';
  }
  document.getElementById('schedule-kind-input').addEventListener('change', syncScheduleKind);
  syncScheduleKind();

  document.getElementById('schedule-create-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = document.getElementById('schedules-status');
    const kind = document.getElementById('schedule-kind-input').value;
    const minutes = Number(document.getElementById('schedule-interval-input').value) || 60;
    const body = { kind, intervalMs: minutes * 60000 };
    if (kind === 'crawl') {
      const url = document.getElementById('schedule-url-input').value.trim();
      if (!url) {
        status.textContent = 'Give the site address for the crawl.';
        return;
      }
      body.url = url;
    } else {
      const monitorId = document.getElementById('schedule-monitor-input').value;
      if (!monitorId) {
        status.textContent = 'Choose the monitor for the checks. Monitors are made in the Monitors section.';
        return;
      }
      body.monitorId = monitorId;
    }
    const { ok, data } = await postJson('/api/schedules', body);
    if (!ok) {
      if (!authPromptTook(data)) {
        showError(document.getElementById('schedules-output'), data && data.error ? data.error.code : 'ERROR', data && data.error ? data.error.message : 'The schedule could not be created.');
      }
      status.textContent = '';
      return;
    }
    await loadSchedules();
    status.textContent = 'Schedule added: ' + kind + ' every ' + everyText(minutes * 60000) + '.';
  });

  // --- Keys (the dashboard) ------------------------------------------

  const keysStatus = document.getElementById('keys-status');
  const keysSignedInBox = document.getElementById('keys-signed-in');
  const keysOutput = document.getElementById('keys-output');
  const signoutButton = document.getElementById('signout-button');

  // The admin token lives in Settings, in this tab's session
  // storage. The Keys section reads it from there to sign in; it is
  // never typed into the Keys section itself.
  function storedAdminToken() {
    try {
      return sessionStorage.getItem('pageglean-admin-token') || '';
    } catch (error) {
      return '';
    }
  }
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
    table.className = 'receipt data-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    const keyHeaders = ['Name', 'Ends with', 'Scopes', 'Limits', 'Last used', 'State', 'Actions'];
    for (const label of keyHeaders) {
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
      [...row.children].forEach((cell, index) => { cell.dataset.label = keyHeaders[index]; });
      const actions = el('td');
      actions.className = 'data-actions';
      actions.dataset.label = 'Actions';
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
    const hasToken = storedAdminToken() !== '';
    document.getElementById('keys-signin').hidden = signedIn || !hasToken;
    document.getElementById('keys-open-settings').hidden = signedIn || hasToken;
    document.getElementById('keys-gate-note').textContent = signedIn
      ? ''
      : hasToken
        ? 'An admin token is saved in Settings. Sign in with it to manage keys.'
        : 'No admin token is saved. Set the admin token in Settings to use the key dashboard.';
    if (signedIn) loadKeys();
  }

  document.getElementById('keys-signin').addEventListener('click', async () => {
    const token = storedAdminToken();
    if (!token) return;
    const { ok, data } = await adminCall('POST', '/api/admin/session', { token });
    if (ok) {
      keysStatus.textContent = 'Signed in. The session lasts 30 minutes.';
      refreshSession();
    } else {
      keysStatus.textContent = data && data.error ? data.error.message : 'Sign-in failed.';
    }
  });

  document.getElementById('keys-open-settings').addEventListener('click', () => activateSection('settings'));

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
    if (!document.getElementById('key-name-input').value.trim()) {
      keysStatus.textContent = 'Give the key a name first.';
      return;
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

  // --- Welcome tour -----------------------------------------------------
  //
  // A short step-through shown the first time the playground is
  // visited in a browser. It sits in the page, in the same style as
  // everything else: no overlay, no darkening. Skipping or finishing
  // marks it seen in the browser's local storage, so it never opens
  // on its own again; Settings can replay it.

  const tourSteps = [
    {
      title: 'Welcome to PageGlean',
      text: 'PageGlean reads web pages and returns their main content as clean markdown, with a receipt showing how much text was kept and how many tokens the markdown uses compared with the raw page. This tour names the main things it can do and where the settings live.',
    },
    {
      title: 'The core work',
      text: 'Scrape reads one page. Crawl reads a site page by page, following links up to the depth and page count you set. Map lists a site\u2019s addresses without reading them. Batch reads a list of addresses as one job. Extract pulls named fields out of a page, against a schema you write, fields you pick from the page itself, or fields described in plain words.',
    },
    {
      title: 'The advanced work',
      text: 'Recipes remember the selectors that work on a site, so later extractions read the same fields again. Monitors watch a page and report what changed. Schedules run crawls and checks on a timer. API keys, in the Keys section, control who can call the server. The same work is also an API, described in the Endpoints section, and a set of tools for other programs over MCP.',
    },
    {
      title: 'Settings',
      text: 'The Settings section holds the API key for servers that require one, and the language model choice for the actions that can use a model. Providers themselves are configured on the server by its operator; Settings shows what this server has. Settings can show this tour again.',
    },
  ];
  let tourIndex = 0;

  function renderTourStep() {
    const step = tourSteps[tourIndex];
    document.getElementById('tour-heading').textContent = step.title;
    document.getElementById('tour-text').textContent = step.text;
    document.getElementById('tour-progress').textContent =
      'Step ' + (tourIndex + 1) + ' of ' + tourSteps.length;
    document.getElementById('tour-back').disabled = tourIndex === 0;
    document.getElementById('tour-next').textContent =
      tourIndex === tourSteps.length - 1 ? 'Finish' : 'Next';
  }

  function showTour() {
    hideSetupPrompt();
    tourIndex = 0;
    renderTourStep();
    const tour = document.getElementById('tour');
    tour.hidden = false;
    tour.scrollIntoView({ block: 'nearest' });
  }

  function endTour() {
    document.getElementById('tour').hidden = true;
    try {
      localStorage.setItem('pageglean-tour-seen', '1');
    } catch (error) {
      // Storage unavailable; the tour may open again next visit.
    }
  }

  document.getElementById('tour-skip').addEventListener('click', endTour);
  document.getElementById('tour-back').addEventListener('click', () => {
    if (tourIndex > 0) {
      tourIndex -= 1;
      renderTourStep();
    }
  });
  document.getElementById('tour-next').addEventListener('click', () => {
    if (tourIndex < tourSteps.length - 1) {
      tourIndex += 1;
      renderTourStep();
    } else {
      endTour();
    }
  });
  document.getElementById('settings-show-tour').addEventListener('click', showTour);

  let tourSeen = true;
  try {
    tourSeen = localStorage.getItem('pageglean-tour-seen') === '1';
  } catch (error) {
    tourSeen = true;
  }
  if (!tourSeen && !window.location.hash.startsWith('#playground=')) showTour();

  refreshSession();
  restorePlaygroundState();
