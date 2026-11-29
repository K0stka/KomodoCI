'use strict';

const byId = (id) => document.getElementById(id);
const editor = byId('editor');
const form = byId('rule-form');
const fields = form.elements;
const deleteDialog = byId('delete-dialog');
const scriptDialog = byId('script-dialog');
const scriptForm = byId('script-form');
let scriptConfig = null;
const addRule = byId('add-rule');
const dropdowns = new Map();

const eventLabels = { push: 'Push', tag: 'Tag', release: 'Release', merge: 'Merge' };
const refKinds = { push: 'Branch', merge: 'Base branch', tag: 'Tag', release: 'Release tag' };
const actionLabels = {
  DeployStack: 'Deploy stack',
  RunProcedure: 'Run procedure',
  RunAction: 'Run action',
  RunBuild: 'Run build',
  RunScript: 'Run script',
};
const eventIcons = { push: 'git-branch', merge: 'git-merge', tag: 'tag', release: 'package' };
const actionIcons = { DeployStack: 'layers', RunProcedure: 'workflow', RunAction: 'zap', RunBuild: 'package', RunScript: 'terminal' };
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
const relativeTimeFormat = new Intl.RelativeTimeFormat(undefined, { style: 'short' });
const relativeTimeUnits = [
  ['year', 365 * 86400], ['month', 30 * 86400], ['day', 86400],
  ['hour', 3600], ['minute', 60],
];
let renderedRules = null;
let renderedRuns = null;
let stateRequest = 0;

let editingId = null;
let deletingId = null;
const pickers = Object.fromEntries(['repo', 'ref', 'target'].map((key) => [key, byId(key + '-options')]));
const steps = [...form.querySelectorAll('.wizard-step')];
const progress = [...editor.querySelectorAll('.steps li')];
const lookups = {};
const manual = 'manual';
const manualLabels = {
  repo: 'Enter repository manually',
  ref: 'Use a custom pattern',
  target: 'Enter target manually',
};
const validRepo = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
let step = 0;
let editorOpener;
let existingRule;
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

function actionParts({ action, target, targetLabel }) {
  if (action === 'RunScript') return { type: actionLabels[action], name: target };
  const label = targetLabel || target;
  const separator = targetLabel ? label.lastIndexOf(' · ') : -1;
  const name = separator >= 0 ? label.slice(0, separator) : label;
  return { type: actionLabels[action], name };
}

// Dropdown and Floating Label interaction patterns from interior.dev.
function enhancePicker(select, searchable) {
  const id = select.id;
  const scope = element('div', 'dropdown');
  const trigger = element('button', 'dropdown-trigger');
  const value = element('span', 'dropdown-value');
  const triggerContent = element('span', 'picker-choice');
  const popup = element('div', 'dropdown-popup');
  const notice = element('p', 'dropdown-status');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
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
  popup.append(notice, list);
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
  return {
    sync, close, trigger,
    setStatus(text) {
      notice.textContent = text;
      notice.hidden = !text;
    },
  };
}

function notify(content, error = false) {
  const region = byId(deleteDialog.open ? 'dialog-toasts' : 'toasts');
  if ([...region.children].some(item => item.dataset.content === content)) return;
  const toast = element('div', error ? 'toast toast-error' : 'toast toast-success');
  toast.dataset.content = content;
  const body = element('div', 'toast-body');
  body.setAttribute('role', error ? 'alert' : 'status');
  body.append(icon(error ? 'circle-alert' : 'check'), element('span', '', content));
  const dismiss = element('button', 'toast-dismiss');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', 'Dismiss notification');
  dismiss.append(icon('x'));
  dismiss.addEventListener('click', () => toast.remove());
  toast.append(body, dismiss);
  if (region.children.length >= 3) region.firstElementChild.remove();
  region.append(toast);
  if (!error) setTimeout(() => toast.remove(), 5000);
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
  const { repo, event, ref, action, target, targetLabel, enabled, scriptConfig } = rule;
  return { repo, event, ref: ref ?? '', action, target, targetLabel, enabled, scriptConfig };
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

function runIndicator(status) {
  const indicator = element('span', 'run-status-indicator');
  indicator.dataset.status = status;
  return indicator;
}

function flowCells(flow) {
  const identity = element('header', 'rule-identity');
  const [owner, repoName] = flow.repo.split('/');
  const repoText = element('div', 'repo-text');
  const ownerLabel = element('span', 'repo-owner', owner);
  ownerLabel.title = owner;
  repoText.append(ownerLabel, element('h2', '', repoName));
  identity.append(repositoryIcon(flow.repo), repoText);

  const trigger = element('div', 'rule-cell rule-trigger');
  const refKind = refKinds[flow.event];
  const refLine = element('div', 'detail-with-icon');
  refLine.append(icon(flow.event === 'tag' || flow.event === 'release' ? 'tag' : 'git-branch'),
    element('span', '', flow.ref || 'Any ' + refKind.toLowerCase()));
  trigger.append(element('div', 'cell-value', eventLabels[flow.event]), refLine);

  const destination = element('div', 'rule-cell rule-destination');
  const action = actionParts(flow);
  const targetLine = element('div', 'action-name detail-with-icon');
  targetLine.append(icon(actionIcons[flow.action]), element('span', '', action.name));
  destination.append(element('div', 'cell-value', action.type), targetLine);
  return [identity, trigger, destination];
}

function komodoLink(className, url) {
  const link = element('a', className);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function komodoLinkIcon() {
  const arrow = element('span', 'run-link-icon', '↗');
  arrow.setAttribute('aria-hidden', 'true');
  return arrow;
}

function renderRules(rules) {
  const list = byId('rule-list');
  byId('mapping-columns').hidden = !rules.length;
  list.replaceChildren();

  if (!rules.length) {
    const empty = element('div', 'empty mapping-empty');
    empty.append(icon('workflow'), element('h2', '', 'No flows yet'),
      element('p', '', 'Connect a GitHub event to a Komodo action.'));
    list.append(empty);
    return;
  }

  for (const rule of rules) {
    const row = element('article', rule.enabled ? 'rule-row' : 'rule-row is-disabled');
    if (!rule.enabled) row.setAttribute('aria-label', 'Disabled flow');
    const result = element('div', 'rule-cell last-run');
    result.append(element('span', 'mobile-label', 'Last run'));
    if (rule.lastRunAt) {
      const status = rule.lastRunStatus || 'unknown';
      const summary = rule.lastRunUrl
        ? komodoLink('last-run-summary', rule.lastRunUrl)
        : element('span', 'last-run-summary');
      const indicator = runIndicator(status);
      indicator.setAttribute('role', 'img');
      indicator.setAttribute('aria-label', status);
      summary.title = `${status[0].toUpperCase()}${status.slice(1)} · ${formatDate(rule.lastRunAt)}`;
      const time = element('time', '', formatRunAge(rule.lastRunAt));
      time.dateTime = rule.lastRunAt;
      summary.append(indicator, time);
      if (rule.lastRunUrl) summary.append(komodoLinkIcon());
      result.append(summary);
    } else {
      result.append(element('span', '', 'Never'));
    }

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
        }, rule.enabled ? 'Flow disabled.' : 'Flow enabled.');
      }, '', rule.enabled ? 'circle-pause' : 'circle-play'),
      actionButton('Delete', `Delete ${rule.name}`, () => {
        deletingId = rule.id;
        byId('delete-description').textContent = `“${rule.name}” will stop responding to new events.`;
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
    row.append(...flowCells(rule), result, controls);
    list.append(row);
  }
}

function formatRunAge(value) {
  const seconds = (Date.now() - Date.parse(value)) / 1000;
  const unit = relativeTimeUnits.find(([, size]) => seconds >= size);
  return unit ? relativeTimeFormat.format(-Math.floor(seconds / unit[1]), unit[0]) : 'Just now';
}

function formatDate(value) {
  if (!value) return 'Unknown time';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown time' : dateFormat.format(date);
}

function runBadge(status) {
  const label = status || 'unknown';
  const indicator = runIndicator(label.toLowerCase());
  indicator.setAttribute('aria-hidden', 'true');
  const badge = element('span', 'status-text', label.replaceAll('_', ' '));
  badge.prepend(indicator);
  return badge;
}

function renderRuns(runs) {
  const list = byId('run-list');
  byId('run-columns').hidden = !runs.length;
  list.replaceChildren();
  if (!runs.length) {
    list.append(element('p', 'empty', 'Activity will appear here after events are processed.'));
    return;
  }

  const recent = [...runs].sort((first, second) =>
    (Date.parse(second.createdAt) || 0) - (Date.parse(first.createdAt) || 0));
  for (const run of recent) {
    const row = element('article', 'run-row');
    const result = element('div', 'rule-cell run-result');
    const timestamp = element('time', 'run-time', formatDate(run.createdAt));
    if (run.createdAt) timestamp.dateTime = run.createdAt;
    result.append(runBadge(run.status), timestamp);
    row.append(...flowCells(run), result);
    if (run.updateUrl) {
      const link = komodoLink('run-link', run.updateUrl);
      link.setAttribute('aria-label', 'View details in Komodo (opens in a new tab)');
      link.append(element('span', 'run-link-label', 'View details'), komodoLinkIcon());
      row.append(link);
    }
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

async function loadState({ background = false } = {}) {
  const requestId = ++stateRequest;
  const state = await request('/api/state');
  if (requestId !== stateRequest || (background && working)) return;
  fields.action.querySelector('[value="RunScript"]').disabled = !state.scriptActionsEnabled;
  const rules = JSON.stringify(state.rules);
  if (!stateLoaded || rules !== renderedRules) {
    renderRules(state.rules);
    renderedRules = rules;
  } else {
    for (const time of byId('rule-list').querySelectorAll('.last-run time')) {
      const age = formatRunAge(time.dateTime);
      if (time.textContent !== age) time.textContent = age;
    }
  }
  const runs = JSON.stringify(state.runs);
  if (!stateLoaded || runs !== renderedRuns) {
    renderRuns(state.runs);
    renderedRuns = runs;
  }
  stateLoaded = true;
}

async function refreshState({ silent = false } = {}) {
  if (working) return;
  if (silent && stateLoaded) {
    try {
      await loadState({ background: true });
    } catch {
      // Keep the current dashboard visible until the next refresh.
    }
    return;
  }
  setWorking(true);
  try {
    await loadState();
  } catch (error) {
    if (!stateLoaded) {
      byId('rule-list').replaceChildren(element('p', 'empty', 'Flows unavailable.'));
      byId('run-list').replaceChildren(element('p', 'empty', 'Activity unavailable.'));
    }
    if (!silent) notify(error.message, true);
  } finally {
    setWorking(false);
  }
}

async function mutate(path, options, success, close) {
  if (working) return;
  setWorking(true);
  try {
    await request(path, options);
    close?.();
    try {
      await loadState();
      notify(success);
    } catch (error) {
      // The write succeeded. Clear stale controls until a refresh can reconcile them.
      stateLoaded = false;
      byId('rule-list').replaceChildren(element('p', 'empty', 'Waiting for flows to reload…'));
      byId('mapping-columns').hidden = true;
      notify(`${success} Could not refresh the dashboard: ${error.message}`, true);
    }
  } catch (error) {
    notify(error.message, true);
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
  if (key === 'ref') {
    const hint = byId('pattern-hint');
    hint.textContent = refHints[fields.event.value];
    hint.hidden = !show;
  }
  if (show && focus) fields[key].focus();
}

function fillPicker(key, placeholder, options = [], preferred = pickers[key].value) {
  const picker = pickers[key];
  const previous = picker.selectedOptions[0];
  const available = options.map(({ value, label, defaultBranch }) => {
    const option = new Option(label, ':' + value);
    if (defaultBranch) option.dataset.defaultBranch = defaultBranch;
    return option;
  });
  const selected = available.find(option => key === 'repo'
    ? option.value.toLowerCase() === preferred.toLowerCase() : option.value === preferred);
  if (!selected && preferred.startsWith(':')) {
    available.unshift(new Option(previous?.value === preferred ? previous.text : preferred.slice(1), preferred));
  }
  picker.replaceChildren(new Option(placeholder, ''), ...available, new Option(manualLabels[key], manual));
  picker.value = selected?.value ?? preferred;
  if (picker.selectedIndex < 0) picker.value = '';
  syncManual(key);
  dropdowns.get(picker).sync();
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

function pickerStatus(key, text) {
  dropdowns.get(pickers[key]).setStatus(text);
}

function loadRepositories() {
  pickerStatus('repo', 'Loading repositories…');
  return lookup('repo', '/api/repositories', ({ repositories }) => {
    const options = repositories.map(({ name, defaultBranch }) => ({ value: name, label: name, defaultBranch }))
      .sort((a, b) => a.label.localeCompare(b.label));
    fillPicker('repo', 'Choose a repository…', options);
    pickerStatus('repo', options.length ? '' : 'No repositories available.');
  }, () => pickerStatus('repo', 'Repository lookup unavailable.'));
}

function refKind() {
  return refKinds[fields.event.value];
}

function loadRefs() {
  lookups.ref?.abort();
  const repo = selection('repo');
  if (!validRepo.test(repo)) {
    pickerStatus('ref', 'Choose a repository to see its refs.');
    return;
  }
  pickerStatus('ref', 'Loading refs…');
  const query = new URLSearchParams({ repo: repo.toLowerCase(), event: fields.event.value });
  return lookup('ref', '/api/refs?' + query, ({ refs }) => {
    const defaultBranch = pickers.repo.selectedOptions[0]?.dataset.defaultBranch;
    const options = [...new Set(refs)].map(ref => ({
      value: ref, label: ref === defaultBranch ? ref + ' (default)' : ref,
    }));
    fillPicker('ref', 'Any ' + refKind().toLowerCase(), options);
    pickerStatus('ref', options.length ? '' : 'No refs available.');
  }, () => pickerStatus('ref', 'Ref lookup unavailable.'));
}

function syncScriptField() {
  const scripting = fields.action.value === 'RunScript';
  byId('script-field').hidden = !scripting;
  byId('target-picker').hidden = scripting;
  if (scripting) byId('target-manual').hidden = true;
  byId('script-summary').textContent = scriptConfig ? scriptConfig.server + ' · ' + scriptConfig.directory : '';
  byId('edit-script').textContent = scriptConfig ? 'Edit script' : 'Configure script';
}

function loadTargets() {
  syncScriptField();
  if (fields.action.value === 'RunScript') {
    lookups.target?.abort();
    return;
  }
  pickerStatus('target', 'Loading targets…');
  const query = new URLSearchParams({ action: fields.action.value });
  return lookup('target', '/api/targets?' + query, ({ targets }) => {
    const options = targets.map(({ id, name, server }) => ({
      value: id, label: server ? name + ' · ' + server : name,
    }));
    fillPicker('target', 'Choose a target…', options);
    pickerStatus('target', options.length ? '' : 'No targets available. Check the Komodo permissions.');
  }, () => pickerStatus('target', 'Target lookup unavailable.'));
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
  steps.forEach((section, position) => { section.hidden = editingId === null && position !== index; });
  progress.forEach((item, position) => {
    item.classList.toggle('complete', position < index);
    if (position === index) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  byId('creation-steps').hidden = editingId !== null;
  byId('back-editor').hidden = editingId !== null || index === 0;
  byId('save-rule').textContent = editingId !== null || index === 1 ? 'Save flow' : 'Continue';
  steps[index].querySelector('h2').focus();
  window.scrollTo(0, 0);
}

function openEditor(rule) {
  const active = document.activeElement;
  editorOpener = active?.closest('.rule-controls')?.querySelector('summary') || active;
  editingId = rule?.id ?? null;
  existingRule = rule;
  scriptConfig = rule?.scriptConfig ?? null;
  editor.classList.toggle('is-edit', Boolean(rule));
  form.reset();
  fields.repo.value = rule?.repo ?? '';
  fields.ref.value = rule?.ref ?? '';
  fields.target.value = rule?.target ?? '';
  fields.event.value = rule?.event ?? 'push';
  fields.action.value = rule?.action ?? 'DeployStack';
  dropdowns.get(fields.event).sync();
  dropdowns.get(fields.action).sync();
  const seed = (key, placeholder, value, label = value) => {
    fillPicker(key, placeholder, value ? [{ value, label }] : [], value ? ':' + value : '');
  };
  seed('repo', 'Choose a repository…', fields.repo.value);
  byId('ref-label').textContent = refKind();
  seed('ref', 'Any ' + refKind().toLowerCase(), fields.ref.value);
  seed('target', 'Choose a target…', fields.target.value, rule?.targetLabel || fields.target.value);
  byId('editor-title').textContent = rule ? 'Edit flow' : 'New flow';
  byId('dashboard').hidden = true;
  byId('dashboard-nav').hidden = true;
  editor.hidden = false;
  showStep(0);
  void loadRepositories();
  void loadRefs();
  void loadTargets();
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
  notify(content, true);
  (pickers[field].value === manual ? fields[field] : dropdowns.get(pickers[field]).trigger).focus();
}



function showDashboardSection() {
  const active = location.hash === '#activity' ? 'activity' : 'flows';
  for (const id of ['flows', 'activity']) byId(id).hidden = id !== active;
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
deleteDialog.addEventListener('close', () => byId('dialog-toasts').replaceChildren());

function resetRef() {
  fields.ref.value = '';
  byId('ref-label').textContent = refKind();
  fillPicker('ref', 'Any ' + refKind().toLowerCase(), [], '');
  void loadRefs();
}

fields.event.addEventListener('change', resetRef);
fields.repo.addEventListener('change', () => {
  if (pickers.repo.value === manual) resetRef();
});
pickers.repo.addEventListener('change', () => {
  syncManual('repo', true);
  resetRef();
});
pickers.ref.addEventListener('change', () => syncManual('ref', true));
fields.action.addEventListener('change', () => {
  fields.target.value = '';
  fillPicker('target', 'Choose a target…', [], '');
  void loadTargets();
});
pickers.target.addEventListener('change', () => syncManual('target', true));

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (working) return;
  const repo = selection('repo');
  const ref = selection('ref');
  const target = selection('target');
  const isEdit = editingId !== null;
  if (!validRepo.test(repo) || repo.length > 200) {
    if (!isEdit && step !== 0) showStep(0);
    return validate('repo', 'Choose a repository or enter owner/repository.');
  }
  if ((pickers.ref.value === manual && !ref) || ref.length > 200) {
    if (!isEdit && step !== 0) showStep(0);
    return validate('ref', 'Enter a pattern up to 200 characters or choose any ref.');
  }
  if (!isEdit && step === 0) {
    showStep(1);
    return;
  }
  const scripting = fields.action.value === 'RunScript';
  if (scripting && !scriptConfig) {
    byId('edit-script').click();
    return;
  }
  if (!scripting && !target) return validate('target', 'Choose a target or enter a name or ID.');
  const body = {
    repo, event: fields.event.value, ref, action: fields.action.value, target,
    targetLabel: targetLabel() || '',
  };
  if (scripting) body.scriptConfig = scriptConfig;
  if (!isEdit) body.enabled = true;
  void mutate(isEdit ? rulePath(editingId) : '/api/rules', {
    method: isEdit ? 'PUT' : 'POST',
    body,
  }, isEdit ? 'Flow updated.' : 'Flow created.', closeEditor);
});

byId('edit-script').addEventListener('click', async () => {
  for (const key of ['server', 'directory', 'code']) {
    scriptForm.elements[key].value = scriptConfig?.[key] ?? '';
    scriptForm.elements[key].setCustomValidity('');
  }
  scriptDialog.showModal();
  try {
    const { targets } = await request('/api/targets?action=RunScript');
    byId('script-servers').replaceChildren(...targets.map(({ name }) => {
      const option = element('option', '');
      option.value = name;
      return option;
    }));
  } catch {
    // A server name can also be entered directly.
  }
});
byId('cancel-script').addEventListener('click', () => scriptDialog.close());
scriptForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const directory = scriptForm.elements.directory;
  if (!directory.value.startsWith('/')) {
    directory.setCustomValidity('Enter an absolute path starting with /.');
    directory.reportValidity();
    return;
  }
  scriptConfig = Object.fromEntries(new FormData(scriptForm));
  syncScriptField();
  scriptDialog.close();
});
scriptForm.elements.directory.addEventListener('input', event => event.target.setCustomValidity(''));

byId('delete-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void mutate(rulePath(deletingId), { method: 'DELETE' }, 'Flow deleted.', () => deleteDialog.close());
});

for (const select of [...Object.values(pickers), fields.event, fields.action]) {
  dropdowns.set(select, enhancePicker(select, Object.values(pickers).includes(select)));
}
setInterval(() => {
  if (!document.hidden && editor.hidden && !deleteDialog.open &&
      !document.activeElement?.closest('.rule-controls')) void refreshState({ silent: true });
}, 15_000);
void refreshState();
