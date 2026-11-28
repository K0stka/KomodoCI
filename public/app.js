'use strict';

const byId = (id) => document.getElementById(id);
const editor = byId('editor');
const form = byId('rule-form');
const fields = form.elements;
const deleteDialog = byId('delete-dialog');
const addRule = byId('add-rule');
const dropdowns = new Map();

const eventLabels = { push: 'Push', tag: 'Tag', release: 'Release', merge: 'Merge' };
const refKinds = { push: 'Branch', merge: 'Base branch', tag: 'Tag', release: 'Release tag' };
const actionLabels = {
  DeployStack: 'Deploy stack',
  RunProcedure: 'Run procedure',
  RunAction: 'Run action',
  RunBuild: 'Run build',
};
const eventIcons = { push: 'git-branch', merge: 'git-merge', tag: 'tag', release: 'package' };
const actionIcons = { DeployStack: 'layers', RunProcedure: 'workflow', RunAction: 'zap', RunBuild: 'package' };
const refHints = {
  push: 'Match a branch name, for example main or feature/*.',
  tag: 'Match a tag name, for example v*.',
  release: 'Match the published release’s tag, for example v*.',
  merge: 'Match the pull request’s base branch, for example main.',
};
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

let editingId = null;
let deletingId = null;
const pickers = Object.fromEntries(['repo', 'ref', 'target'].map((key) => [key, byId(key + '-options')]));
const steps = [...form.querySelectorAll('.wizard-step')];
const progress = [...editor.querySelectorAll('.steps li')];
const lookups = {};
const manual = 'manual';
const validRepo = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
let step = 0;
let editorOpener;
let existingRule;
let reviewedRule;
const manuallyChosen = new Set();
let stateLoaded = false;
let working = false;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content != null) node.textContent = content;
  return node;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(ns, 'use');
  shape.setAttribute('href', '/icons.svg#' + name);
  svg.append(shape);
  return svg;
}

function repositoryIcon(repository) {
  const name = repository.split('/').at(-1);
  const words = name.match(/[a-z0-9]+/gi) || [];
  const first = words[0];
  if (!first) return icon('book-open');
  const second = first.slice(1).match(/[0-9]/)?.[0] ||
    (words.length > 1 ? words.at(-1)[0] : first.at(-1));
  let hash = 0;
  for (const char of repository.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  const stamp = element('span', `repo-icon repo-color-${(hash >>> 0) % 8}`, (first[0] + second).toUpperCase());
  stamp.setAttribute('aria-hidden', 'true');
  return stamp;
}

function pickerIcon(select, option) {
  const selected = option?.value || '';
  if (select === pickers.repo) {
    return selected.startsWith(':') ? repositoryIcon(selected.slice(1)) : icon('book-open');
  }
  if (select === pickers.ref || select === fields.event) return icon(eventIcons[select === fields.event ? selected : fields.event.value] || 'git-branch');
  return icon(actionIcons[select === fields.action ? selected : fields.action.value] || 'layers');
}

// Dropdown and Floating Label interaction patterns from interior.dev.
function enhancePicker(select, searchable) {
  const id = select.id;
  const scope = element('div', 'dropdown');
  const trigger = element('button', 'dropdown-trigger');
  const value = element('span', 'dropdown-value');
  const triggerContent = element('span', 'picker-choice');
  const popup = element('div', 'dropdown-popup');
  const list = element('div', 'dropdown-list');
  const filter = searchable ? element('input', 'dropdown-search') : null;
  const keyboard = filter || list;
  value.id = id + '-value';
  list.id = id + '-list';
  trigger.type = 'button';
  trigger.id = id + '-trigger';
  trigger.setAttribute('aria-labelledby', id + '-label ' + value.id);
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-controls', list.id);
  trigger.setAttribute('aria-expanded', 'false');
  const description = select.getAttribute('aria-describedby');
  if (description) trigger.setAttribute('aria-describedby', description);
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-labelledby', id + '-label');
  list.tabIndex = -1;
  if (filter) {
    const search = element('div', 'dropdown-filter');
    filter.placeholder = 'Filter options…';
    filter.setAttribute('role', 'combobox');
    filter.setAttribute('aria-label', 'Filter options');
    filter.setAttribute('aria-autocomplete', 'list');
    filter.setAttribute('aria-controls', list.id);
    filter.setAttribute('aria-expanded', 'true');
    filter.autocomplete = 'off';
    search.append(icon('search'), filter);
    popup.append(search);
  }
  popup.append(list);
  popup.hidden = true;
  trigger.append(triggerContent, icon('chevron-down'));
  scope.append(trigger, popup);
  select.hidden = true;
  byId(id + '-label').htmlFor = trigger.id;
  select.after(scope);
  let options = [];
  let active = -1;

  function sync() {
    const selected = select.selectedOptions[0];
    value.textContent = selected?.textContent || 'Choose an option…';
    triggerContent.replaceChildren(pickerIcon(select, selected), value);
    if (!popup.hidden) render();
  }

  function highlight(index, scroll = false) {
    list.children[active]?.classList.remove('active');
    active = index;
    const row = list.children[index];
    if (!row || index < 0) return keyboard.removeAttribute('aria-activedescendant');
    row.classList.add('active');
    keyboard.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }

  function render() {
    const term = filter?.value.trim().toLowerCase() || '';
    options = [...select.options].filter(option => !option.disabled && option.text.toLowerCase().includes(term));
    list.replaceChildren(...options.map((option, index) => {
      const row = element('div', 'dropdown-option');
      row.id = id + '-option-' + index;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(option.selected));
      const choice = element('span', 'picker-choice');
      choice.append(pickerIcon(select, option), element('span', '', option.text));
      row.append(choice);
      if (option.selected) row.append(icon('check'));
      row.addEventListener('mousedown', event => event.preventDefault());
      row.addEventListener('click', () => choose(index));
      return row;
    }));
    active = -1;
    if (!options.length) list.append(element('p', 'dropdown-empty', 'No matching options'));
    const selected = options.findIndex(option => option.selected);
    highlight(selected >= 0 ? selected : options.length ? 0 : -1);
  }

  function close(focus = false) {
    if (popup.hidden) return;
    popup.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }

  function open() {
    if (filter) filter.value = '';
    popup.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    render();
    keyboard.focus();
  }

  function choose(index) {
    const option = options[index];
    if (!option) return;
    close(true);
    select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  trigger.addEventListener('click', () => popup.hidden ? open() : close());
  trigger.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    open();
  });
  scope.addEventListener('focusout', event => {
    if (!scope.contains(event.relatedTarget)) close();
  });
  keyboard.addEventListener('keydown', event => {
    const key = event.key;
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(key)) return;
    event.preventDefault();
    if (key === 'Escape') close(true);
    else if (key === 'Enter') choose(active);
    else if (options.length) {
      const index = active + (key === 'ArrowDown' ? 1 : -1);
      highlight(Math.max(0, Math.min(options.length - 1, index)), true);
    }
  });
  filter?.addEventListener('input', render);
  select.addEventListener('change', sync);
  sync();
  return { sync, close, trigger };
}

function message(id, content, error = false) {
  const node = byId(id);
  node.textContent = content;
  node.hidden = !content;
  node.classList.toggle('error', error);
}

async function request(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-KomodoCI'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    cache: 'no-store',
  });
  if (response.status === 204) return;
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Request failed (HTTP ${response.status}).`);
  if (!data && method === 'GET') throw new Error('The server returned an invalid response.');
  return data;
}

function ruleBody(rule) {
  const { repo, event, ref, action, target, targetLabel, enabled } = rule;
  return { repo, event, ref: ref ?? '', action, target, targetLabel, enabled };
}

function rulePath(id) {
  return `/api/rules/${encodeURIComponent(id)}`;
}

function actionButton(label, title, onClick, className = '', glyph) {
  const button = element('button', className, label);
  if (glyph) {
    button.classList.add('with-icon');
    button.prepend(icon(glyph));
  }
  button.type = 'button';
  button.setAttribute('aria-label', title);
  button.addEventListener('click', onClick);
  return button;
}

function badge(label, tone) {
  return element('span', `status-text ${tone}`, label);
}

function renderRules(rules, runs) {
  const list = byId('rule-list');
  const enabled = rules.filter((rule) => rule.enabled).length;
  const summary = byId('rule-summary');
  summary.textContent = `${rules.length} ${rules.length === 1 ? 'mapping' : 'mappings'} · ${enabled} enabled`;
  summary.hidden = !rules.length;
  byId('mapping-columns').hidden = !rules.length;
  list.replaceChildren();

  if (!rules.length) {
    const empty = element('div', 'empty mapping-empty');
    empty.append(icon('workflow'), element('h2', '', 'No mappings yet'),
      element('p', '', 'Connect a GitHub event to a Komodo action.'));
    list.append(empty);
    return;
  }

  for (const rule of rules) {
    const row = element('article', 'rule-row');
    const identity = element('header', 'rule-identity');
    identity.append(repositoryIcon(rule.repo), element('h2', '', rule.repo));
    const trigger = element('div', 'rule-cell rule-trigger');
    const triggerValue = element('div', 'cell-value');
    triggerValue.append(icon(eventIcons[rule.event]), element('span', '', eventLabels[rule.event]));
    trigger.append(element('span', 'mobile-label', 'Trigger'),
      triggerValue,
      element(rule.ref ? 'code' : 'span', 'cell-detail', rule.ref || 'Any ' + refKinds[rule.event].toLowerCase()));
    const destination = element('div', 'rule-cell rule-destination');
    const destinationValue = element('div', 'cell-value');
    destinationValue.append(icon(actionIcons[rule.action]), element('span', '', rule.targetLabel || rule.target));
    destination.append(element('span', 'mobile-label', 'Destination'),
      destinationValue,
      element('span', 'cell-detail', actionLabels[rule.action] ?? rule.action));

    const result = element('div', 'rule-cell last-run');
    result.append(element('span', 'mobile-label', 'Last run'));
    const latest = runs.find(run => run.ruleId === rule.id);
    result.append(latest ? runBadge(latest.status) : element('span', 'cell-detail', 'No runs yet'));

    const controls = element('details', 'rule-controls');
    const show = element('summary', 'row-menu-button');
    show.setAttribute('aria-label', `Actions for ${rule.name}`);
    show.append(icon('ellipsis'));
    const menu = element('div', 'row-menu');
    const toggle = rule.enabled ? 'Disable' : 'Enable';
    menu.append(
      actionButton('Edit', `Edit ${rule.name}`, () => openEditor(rule), '', 'pencil'),
      actionButton(toggle, `${toggle} ${rule.name}`, () => {
        void mutate(rulePath(rule.id), {
          method: 'PUT',
          body: { ...ruleBody(rule), enabled: !rule.enabled },
        }, rule.enabled ? 'Mapping disabled.' : 'Mapping enabled.');
      }, '', rule.enabled ? 'circle-pause' : 'circle-play'),
      actionButton('Delete', `Delete ${rule.name}`, () => {
        deletingId = rule.id;
        byId('delete-description').textContent = `“${rule.name}” will stop responding to new events.`;
        message('delete-error', '');
        deleteDialog.showModal();
      }, 'text-danger', 'trash'),
    );
    menu.addEventListener('click', event => {
      if (event.target.closest('button')) controls.open = false;
    });
    controls.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        controls.open = false;
        show.focus();
      }
    });
    controls.append(show, menu);
    row.append(identity, trigger, destination, result, controls);
    if (!rule.enabled) {
      const disabled = element('div', 'mapping-disabled with-icon', 'Mapping disabled');
      disabled.prepend(icon('circle-pause'));
      row.append(disabled);
    }
    list.append(row);
  }
}

function formatDate(value) {
  if (!value) return 'Unknown time';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown time' : dateFormat.format(date);
}

function runBadge(status) {
  const label = status || 'unknown';
  const normalized = label.toLowerCase();
  let tone = 'neutral';
  if (['ok', 'success', 'succeeded', 'completed'].includes(normalized)) tone = 'positive';
  if (['error', 'failed', 'failure'].includes(normalized)) tone = 'negative';
  return badge(label.replaceAll('_', ' '), tone);
}

function renderRuns(runs) {
  const list = byId('run-list');
  list.replaceChildren();
  if (!runs.length) {
    list.append(element('p', 'empty', 'Activity will appear here after events are processed.'));
    return;
  }

  const recent = [...runs].sort((first, second) =>
    (Date.parse(second.createdAt) || 0) - (Date.parse(first.createdAt) || 0));
  for (const run of recent) {
    const row = element('article', 'run-row');
    const body = element('div', 'run-body');
    const context = element('p', 'run-context');
    context.append(repositoryIcon(run.repo), element('span', 'mono', run.repo),
      element('span', 'run-source', [eventLabels[run.event], run.ref].filter(Boolean).join(' · ')));
    const destination = [actionLabels[run.action] ?? run.action, run.targetLabel || run.target].filter(Boolean);
    body.append(
      element('h2', '', destination.join(' · ') || 'GitHub event'),
      context,
    );
    if (run.detail && run.status !== 'succeeded') body.append(element('p', 'run-detail', run.detail));

    const meta = element('div', 'run-meta');
    meta.append(runBadge(run.status), element('span', 'run-time', formatDate(run.createdAt)));
    row.append(body, meta);
    list.append(row);
  }
}

function setWorking(value) {
  working = value;
  addRule.disabled = value || !stateLoaded;
  for (const button of byId('rule-list').querySelectorAll('button')) button.disabled = value;
  for (const id of ['save-rule', 'confirm-delete', 'back-editor', 'cancel-editor', 'cancel-delete']) {
    byId(id).disabled = value;
  }
}

async function loadState() {
  const state = await request('/api/state');
  renderRules(state.rules, state.runs);
  renderRuns(state.runs);
  stateLoaded = true;
}

async function refreshState() {
  if (working) return;
  setWorking(true);
  message('notice', '');
  try {
    await loadState();
  } catch (error) {
    if (!stateLoaded) {
      byId('rule-summary').hidden = false;
      byId('rule-summary').textContent = 'Mappings unavailable';
      byId('run-list').replaceChildren(element('p', 'empty', 'Activity unavailable.'));
    }
    message('notice', error.message, true);
  } finally {
    setWorking(false);
  }
}

async function mutate(path, options, success, close, errorId = 'notice') {
  if (working) return;
  setWorking(true);
  message(errorId, '');
  try {
    await request(path, options);
    close?.();
    try {
      await loadState();
      message('notice', success);
    } catch (error) {
      // The write succeeded. Clear stale controls until a refresh can reconcile them.
      stateLoaded = false;
      byId('rule-list').replaceChildren();
      byId('mapping-columns').hidden = true;
      byId('rule-summary').hidden = false;
      byId('rule-summary').textContent = 'Waiting for mappings to reload…';
      message('notice', `${success} Could not refresh the dashboard: ${error.message}`, true);
    }
  } catch (error) {
    message(errorId, error.message, true);
  } finally {
    setWorking(false);
  }
}

function selection(key) {
  const value = pickers[key].value;
  return value === manual ? fields[key].value.trim() : value.slice(1);
}

function syncManual(key, focus = false) {
  const show = pickers[key].value === manual;
  byId(key + '-manual').hidden = !show;
  if (show && focus) fields[key].focus();
}

function fillPicker(key, placeholder, manualLabel, options, preferred, fallback = '') {
  const picker = pickers[key];
  picker.replaceChildren(new Option(placeholder, ''),
    ...options.map(({ value, label }) => new Option(label, ':' + value)),
    new Option(manualLabel, manual));
  picker.value = preferred;
  if (picker.selectedIndex < 0) picker.value = fallback;
  syncManual(key);
  dropdowns.get(picker)?.sync();
}

async function lookup(key, path, apply, failed) {
  lookups[key]?.abort();
  const controller = new AbortController();
  lookups[key] = controller;
  try {
    const data = await request(path, { signal: controller.signal });
    if (!controller.signal.aborted) apply(data);
  } catch {
    if (!controller.signal.aborted) failed();
  }
}

function loadRepositories() {
  const manualLabel = 'Enter repository manually';
  const update = (items, hint, initial = false) => {
    const picker = pickers.repo;
    const preferred = picker.value;
    const options = items.map(({ name, defaultBranch }) => ({
      value: name,
      label: name,
      defaultBranch,
    })).sort((a, b) => a.label.localeCompare(b.label));
    const selected = options.find(({ value }) => value.toLowerCase() === selection('repo').toLowerCase());
    fillPicker('repo', 'Choose a repository…', manualLabel, options,
      selected && !manuallyChosen.has('repo') ? ':' + selected.value : preferred,
      items.length || initial ? '' : manual);
    const defaultBranches = new Map(options.map(({ value, defaultBranch }) => [':' + value, defaultBranch]));
    for (const option of picker.options) {
      const branch = defaultBranches.get(option.value);
      if (branch) option.dataset.defaultBranch = branch;
    }
    message('repo-hint', hint);
    void loadRefs();
  };
  update([], 'Looking up repositories…', true);
  return lookup('repo', '/api/repositories', ({ repositories, source }) => {
    update(repositories, repositories.length
      ? (source === 'observed' ? 'Showing repositories seen in GitHub events.' : '')
      : 'No repositories found. Enter a repository manually.');
  }, () => update([], 'Repository lookup unavailable. Enter a repository manually.'));
}

function refKind() {
  return refKinds[fields.event.value];
}

function loadRefs() {
  lookups.ref?.abort();
  const kind = refKind();
  byId('ref-label').textContent = kind;
  byId('event-hint').textContent = refHints[fields.event.value];
  const repo = selection('repo');
  const defaultBranch = pickers.repo.selectedOptions[0]?.dataset.defaultBranch;
  const update = (refs, hint) => {
    const preferred = pickers.ref.value;
    const options = [...new Set(refs)].map((ref) => ({
      value: ref,
      label: ref === defaultBranch ? ref + ' (default)' : ref,
    }));
    const current = options.find(({ value }) => value === selection('ref'));
    const restore = preferred === manual && !manuallyChosen.has('ref') && current;
    fillPicker('ref', 'Any ' + kind.toLowerCase(), 'Use a custom pattern', options,
      restore ? ':' + current.value : preferred, fields.ref.value ? manual : '');
    message('ref-hint', hint);
  };
  if (!validRepo.test(repo)) {
    update([], '');
    return;
  }

  // Keep a previously selected ref while refreshing the list.
  const current = pickers.ref.value.startsWith(':') ? [selection('ref')] : [];
  update(current, 'Looking up refs…');
  const query = new URLSearchParams({ repo: repo.toLowerCase(), event: fields.event.value });
  return lookup('ref', '/api/refs?' + query, ({ refs, source }) => {
    update([...refs, ...current], refs.length
      ? (source === 'observed' ? 'Showing refs seen in GitHub events.' : '')
      : 'No refs found. Use any ref or enter a custom pattern.');
  }, () => update(current, 'Ref lookup unavailable. Use any ref or enter a custom pattern.'));
}

function loadTargets() {
  const picker = pickers.target;
  const update = (targets, hint, initial = false) => {
    const value = selection('target');
    const selected = targets.find(({ id }) => id === value);
    const options = targets.map(({ id, name, server }) => ({
      value: id,
      label: server ? name + ' · ' + server : name,
    }));
    fillPicker('target', 'Choose a target…', 'Enter target manually', options,
      selected && !manuallyChosen.has('target') ? ':' + selected.id : picker.value,
      targets.length || initial ? '' : manual);
    message('target-hint', hint);
  };
  update([], 'Looking up targets…', true);
  const query = new URLSearchParams({ action: fields.action.value });
  return lookup('target', '/api/targets?' + query, ({ targets }) => {
    update(targets, targets.length ? '' : 'No targets available. Grant komodoci Execute on the target in Komodo.');
  }, () => update([], 'Target lookup unavailable. Enter a target name or ID manually.'));
}

function targetLabel() {
  if (pickers.target.value !== manual) return pickers.target.selectedOptions[0]?.textContent;
  if (existingRule?.action === fields.action.value && existingRule.target === selection('target')) {
    return existingRule.targetLabel;
  }
}

function showStep(index) {
  for (const dropdown of dropdowns.values()) dropdown.close();
  step = index;
  steps.forEach((section, position) => { section.hidden = position !== index; });
  progress.forEach((item, position) => {
    item.classList.toggle('complete', position < index);
    if (position === index) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  byId('back-editor').hidden = index === 0;
  byId('save-rule').textContent = index === 2 ? 'Save mapping' : 'Continue';
  message('form-error', '');
  steps[index].querySelector('h2').focus();
  window.scrollTo(0, 0);
}

function openEditor(rule) {
  const active = document.activeElement;
  editorOpener = active?.closest('.rule-controls')?.querySelector('summary') || active;
  editingId = rule?.id ?? null;
  existingRule = rule;
  reviewedRule = null;
  manuallyChosen.clear();
  form.reset();
  fields.repo.value = rule?.repo ?? '';
  fields.ref.value = rule?.ref ?? '';
  fields.target.value = rule?.target ?? '';
  fields.event.value = rule?.event ?? 'push';
  fields.action.value = rule?.action ?? 'DeployStack';
  fields.enabled.checked = rule?.enabled ?? true;
  dropdowns.get(fields.event).sync();
  dropdowns.get(fields.action).sync();
  for (const key of Object.keys(pickers)) {
    fillPicker(key, '', '', [], fields[key].value ? manual : '');
  }
  byId('editor-title').textContent = rule ? 'Edit mapping' : 'New mapping';
  byId('dashboard').hidden = true;
  byId('dashboard-nav').hidden = true;
  editor.hidden = false;
  showStep(0);
  void loadRepositories();
}

function closeEditor() {
  for (const controller of Object.values(lookups)) controller.abort();
  for (const dropdown of dropdowns.values()) dropdown.close();
  editor.hidden = true;
  byId('dashboard').hidden = false;
  byId('dashboard-nav').hidden = false;
  editorOpener?.focus();
}

function validate(field, content) {
  message('form-error', content, true);
  (pickers[field].value === manual ? fields[field] : dropdowns.get(pickers[field]).trigger).focus();
}

function review(id, entries) {
  byId(id).replaceChildren(...entries.flatMap(([label, value]) => [
    element('dt', '', label),
    element('dd', '', value),
  ]));
}

function showDashboardSection() {
  const active = location.hash === '#activity' ? 'activity' : 'mappings';
  for (const id of ['mappings', 'activity']) byId(id).hidden = id !== active;
  for (const link of byId('dashboard-nav').querySelectorAll('a')) {
    if (link.hash === '#' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

window.addEventListener('hashchange', () => {
  showDashboardSection();
  if (!editor.hidden || !stateLoaded) return;
  void refreshState();
});
document.addEventListener('click', event => {
  for (const menu of byId('rule-list').querySelectorAll('.rule-controls[open]')) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
showDashboardSection();
addRule.addEventListener('click', () => openEditor());
byId('cancel-editor').addEventListener('click', closeEditor);
byId('back-editor').addEventListener('click', () => showStep(step - 1));
byId('cancel-delete').addEventListener('click', () => deleteDialog.close());
deleteDialog.addEventListener('cancel', (event) => {
  if (working) event.preventDefault();
});

function resetRef() {
  fields.ref.value = '';
  manuallyChosen.add('ref');
  pickers.ref.value = '';
  void loadRefs();
}

fields.event.addEventListener('change', resetRef);
fields.repo.addEventListener('change', resetRef);
pickers.repo.addEventListener('change', () => {
  manuallyChosen.add('repo');
  syncManual('repo', true);
  resetRef();
});
pickers.ref.addEventListener('change', () => {
  manuallyChosen.add('ref');
  syncManual('ref', true);
});
fields.action.addEventListener('change', () => {
  fields.target.value = '';
  pickers.target.value = '';
  manuallyChosen.delete('target');
  void loadTargets();
});
pickers.target.addEventListener('change', () => {
  manuallyChosen.add('target');
  syncManual('target', true);
});

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (working) return;
  const repo = selection('repo');
  const ref = selection('ref');
  const target = selection('target');
  if (step === 0) {
    if (!validRepo.test(repo)) return validate('repo', 'Choose a repository or enter owner/repository.');
    if (pickers.ref.value === manual && !ref) return validate('ref', 'Enter a pattern or choose any ref.');
    showStep(1);
    if (!lookups.target || lookups.target.signal.aborted) void loadTargets();
    return;
  }
  if (step === 1) {
    if (!target) return validate('target', 'Choose a target or enter a name or ID.');
    reviewedRule = {
      repo, event: fields.event.value, ref, action: fields.action.value, target,
      targetLabel: targetLabel() || '',
    };
    review('review-trigger', [
      ['Repository', repo],
      ['Event', eventLabels[fields.event.value]],
      [refKind(), ref || 'Any ' + refKind().toLowerCase()],
    ]);
    review('review-destination', [
      ['Action', actionLabels[fields.action.value]],
      ['Target', reviewedRule.targetLabel || target],
    ]);
    showStep(2);
    return;
  }

  const body = { ...reviewedRule, enabled: fields.enabled.checked };
  const isEdit = editingId !== null;
  void mutate(isEdit ? rulePath(editingId) : '/api/rules', {
    method: isEdit ? 'PUT' : 'POST',
    body,
  }, isEdit ? 'Mapping updated.' : 'Mapping created.', closeEditor, 'form-error');
});

byId('delete-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void mutate(rulePath(deletingId), { method: 'DELETE' }, 'Mapping deleted.', () => deleteDialog.close(), 'delete-error');
});

for (const select of [...Object.values(pickers), fields.event, fields.action]) {
  dropdowns.set(select, enhancePicker(select, Object.values(pickers).includes(select)));
}
setInterval(() => {
  if (!document.hidden && editor.hidden && !deleteDialog.open &&
      !document.activeElement?.closest('.rule-controls')) void refreshState();
}, 15_000);
void refreshState();
