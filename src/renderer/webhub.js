/**
 * Main docks the selected project's native views in the rectangle to the right of the sidebar.
 */
(function () {
  'use strict';

  const api = window.webhub;
  const toggle = document.getElementById('hubToggle');
  const projectsEl = document.getElementById('hubProjects');
  const sidebar = document.getElementById('hubSidebar');
  const resizer = document.getElementById('hubResizer');
  const filterEl = document.getElementById('hubFilter');
  const listEl = document.getElementById('hubList');
  const noMatchEl = document.getElementById('hubNoMatch');
  const emptyEl = document.getElementById('hubEmpty');
  const slotEl = document.getElementById('hubSlot');

  let state = { open: true, selectedProjectId: '', projects: [] };
  let rows = [];
  let activeIndex = -1;
  let lastRectKey = '';
  let pendingRect = 0;

  const slotRect = () => {
    const r = slotEl.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };

  // The dock is a native view bound to a rectangle: re-measure after a resize, and only when
  // the rectangle actually changed (a resize burst must not spam Main).
  function pushSlot(delay) {
    if (!api || !state.selectedProjectId) return;
    clearTimeout(pendingRect);
    pendingRect = setTimeout(sendSlot, delay || 16);
  }

  function sendSlot() {
    const rect = slotRect();
    if (rect.width < 40 || rect.height < 40) return;
    const key = rect.x + ',' + rect.y + ',' + rect.width + ',' + rect.height;
    if (key === lastRectKey) return;
    lastRectKey = key;
    void api.op({ op: 'rect', rect });
  }

  function setActive(index) {
    listEl.children[activeIndex]?.classList.remove('is-active');
    activeIndex = rows.length ? Math.max(0, Math.min(rows.length - 1, index)) : -1;
    const active = listEl.children[activeIndex];
    if (!active) {
      filterEl.removeAttribute('aria-activedescendant');
      return;
    }
    active.classList.add('is-active');
    filterEl.setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView({ block: 'nearest' });
  }

  function choose(projectId) {
    if (!api || !projectId) return;
    void api.op({ op: 'select', projectId });
  }

  function updateTabs(li, tabCount) {
    li.firstElementChild.classList.toggle('is-live', tabCount > 0);
    li.lastElementChild.textContent = tabCount > 0 ? tabCount + ' tab' : '—';
  }

  function renderRows() {
    const query = filterEl.value.trim().toLowerCase();
    rows = query ? state.projects.filter((p) => p.name.toLowerCase().includes(query)) : state.projects;
    const selected = state.selectedProjectId;
    listEl.textContent = '';
    for (const project of rows) {
      const li = document.createElement('li');
      li.id = 'hub-option-' + project.projectId;
      li.title = project.name;
      li.setAttribute('role', 'option');
      li.setAttribute('data-project-id', project.projectId);
      li.setAttribute('aria-selected', project.projectId === selected ? 'true' : 'false');
      const dot = document.createElement('span');
      dot.className = 'hub-option-dot';
      const name = document.createElement('span');
      name.className = 'hub-option-name';
      name.textContent = project.name;
      const count = document.createElement('span');
      count.className = 'hub-option-count';
      li.append(dot, name, count);
      updateTabs(li, project.tabCount);
      li.addEventListener('click', () => choose(project.projectId));
      listEl.appendChild(li);
    }
    noMatchEl.hidden = rows.length > 0;
    const current = rows.findIndex((p) => p.projectId === selected);
    setActive(current);
  }

  function render() {
    const hasSelection = Boolean(state.selectedProjectId);
    emptyEl.hidden = hasSelection;
    slotEl.hidden = !hasSelection;
    if (hasSelection) pushSlot(0);
  }

  function apply(next) {
    if (!next || typeof next !== 'object') return;
    const selectionChanged = next.selectedProjectId !== state.selectedProjectId;
    const previous = state.projects;
    state = {
      open: next.open !== false,
      selectedProjectId: typeof next.selectedProjectId === 'string' ? next.selectedProjectId : '',
      projects: Array.isArray(next.projects) ? next.projects : [],
    };
    if (selectionChanged) lastRectKey = '';
    // A tab-count push must not move the keyboard cursor or scroll back to the selected project.
    const projects = state.projects;
    if (selectionChanged || !previous.length || projects.length !== previous.length ||
        projects.some((p, i) => p.projectId !== previous[i].projectId || p.name !== previous[i].name)) {
      renderRows();
    } else {
      projects.forEach((project, i) => {
        if (project.tabCount === previous[i].tabCount) return;
        const li = document.getElementById('hub-option-' + project.projectId);
        if (li) updateTabs(li, project.tabCount);
      });
    }
    render();
  }

  const minWidth = 140;
  const maxWidth = () => Math.min(400, Math.floor(window.innerWidth * 0.45));
  let drag = null;

  function updateWidthInfo() {
    if (projectsEl.hidden) return;
    resizer.setAttribute('aria-valuemin', String(minWidth));
    resizer.setAttribute('aria-valuemax', String(maxWidth()));
    resizer.setAttribute('aria-valuenow', String(sidebar.offsetWidth));
  }

  function resizeSidebar(width) {
    const next = Math.max(minWidth, Math.min(maxWidth(), Math.round(width)));
    sidebar.style.setProperty('--hub-width', next + 'px');
    resizer.setAttribute('aria-valuenow', String(next));
    if (state.selectedProjectId) sendSlot();
  }

  resizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, offset: event.clientX - sidebar.offsetWidth };
    if (event.isTrusted) resizer.setPointerCapture(event.pointerId);
    resizer.classList.add('is-dragging');
    event.preventDefault();
  });

  resizer.addEventListener('pointermove', (event) => {
    if (drag?.id === event.pointerId) resizeSidebar(event.clientX - drag.offset);
  });

  function stopResize(event) {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    resizer.classList.remove('is-dragging');
  }

  resizer.addEventListener('pointerup', stopResize);
  resizer.addEventListener('pointercancel', stopResize);
  resizer.addEventListener('lostpointercapture', stopResize);
  resizer.addEventListener('keydown', (event) => {
    let next;
    if (event.key === 'ArrowLeft') next = sidebar.offsetWidth - 16;
    else if (event.key === 'ArrowRight') next = sidebar.offsetWidth + 16;
    else if (event.key === 'Home') next = minWidth;
    else if (event.key === 'End') next = maxWidth();
    else return;
    event.preventDefault();
    resizeSidebar(next);
  });

  updateWidthInfo();
  toggle.addEventListener('click', () => {
    projectsEl.hidden = !projectsEl.hidden;
    toggle.setAttribute('aria-expanded', String(!projectsEl.hidden));
    toggle.title = projectsEl.hidden ? 'Mở thanh dự án' : 'Thu gọn thanh dự án';
    updateWidthInfo();
    // Move the native view on this click, before it can cover the expanded sidebar.
    if (state.selectedProjectId) sendSlot();
  });

  filterEl.addEventListener('input', renderRows);

  filterEl.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive(activeIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(activeIndex - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const project = rows[activeIndex];
      if (project) choose(project.projectId);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      filterEl.value = '';
      renderRows();
    }
  });

  window.addEventListener('resize', () => {
    updateWidthInfo();
    pushSlot(30);
  });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => pushSlot(30)).observe(slotEl);

  if (api) {
    api.onEvent(apply);
    void api.op({ op: 'state' }).then(apply).catch(() => {});
  }
})();
