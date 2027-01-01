(() => {
  'use strict';

  // 1. Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // 2. Native <dialog> open/close + Invoker Commands fallback + Safari closedby="any" fallback
  document.addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-dialog-open]');
    if (openBtn) {
      const dlg = document.getElementById(openBtn.getAttribute('data-dialog-open'));
      if (dlg && typeof dlg.showModal === 'function' && !dlg.open) {
        dlg.showModal();
      }
      return;
    }
    const closeBtn = e.target.closest('[data-dialog-close]');
    if (closeBtn) {
      const dlg = document.getElementById(closeBtn.getAttribute('data-dialog-close'));
      if (dlg && typeof dlg.close === 'function') {
        dlg.close('cancel');
      }
    }
  });

  if (
    typeof HTMLButtonElement !== 'undefined' &&
    !('commandForElement' in HTMLButtonElement.prototype)
  ) {
    document.addEventListener('click', (e) => {
      const cmdBtn = e.target.closest('button[command][commandfor]');
      if (!cmdBtn) return;
      const target = document.getElementById(cmdBtn.getAttribute('commandfor'));
      const cmd = cmdBtn.getAttribute('command');
      if (!target) return;
      if (cmd === 'show-modal' && typeof target.showModal === 'function' && !target.open) {
        target.showModal();
      } else if (cmd === 'close' && typeof target.close === 'function') {
        target.close('cancel');
      }
    });
  }

  if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }

  // 3. Settings Cog Popover Menu (aria-expanded sync + anchor-positioning fallback)
  const settingsMenu = document.getElementById('admin-settings-menu');
  const settingsBtn = document.getElementById('admin-settings-btn');
  if (settingsMenu && settingsBtn) {
    const supportsAnchor =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('position-area', 'block-end') &&
      CSS.supports('anchor-name', '--a');

    const positionSettingsMenu = () => {
      if (supportsAnchor) return;
      const btnRect = settingsBtn.getBoundingClientRect();
      const menuRect = settingsMenu.getBoundingClientRect();
      const top = Math.min(window.innerHeight - menuRect.height - 8, btnRect.bottom + 6);
      const left = Math.max(
        8,
        Math.min(btnRect.right - menuRect.width, window.innerWidth - menuRect.width - 8)
      );
      settingsMenu.style.top = `${top}px`;
      settingsMenu.style.left = `${left}px`;
    };

    settingsMenu.addEventListener('toggle', (e) => {
      const isOpen = e.newState === 'open';
      settingsBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (isOpen) positionSettingsMenu();
    });

    window.addEventListener('resize', () => {
      if (!supportsAnchor && settingsMenu.matches?.(':popover-open')) {
        positionSettingsMenu();
      }
    });
  }

  // 4. Dynamic Chore Form Fieldsets
  const choreForm = document.querySelector('[data-chore-form]');
  if (choreForm) {
    const assignSelect = choreForm.querySelector('[data-toggle-source="assignment"]');
    const schedSelect = choreForm.querySelector('[data-toggle-source="schedule"]');
    const intervalInput = choreForm.querySelector('#interval');
    const weekOffsetInput = choreForm.querySelector('#week_offset');
    const haWebhookToggle = choreForm.querySelector('[data-ha-webhook-toggle]');
    const assignStartGroup = choreForm.querySelector('[data-assign-group="start"]');
    const assignStartSelect = choreForm.querySelector('[data-assign-start-select]');
    const assignStartLabel = choreForm.querySelector('[data-assign-start-label]');
    const assignStartHint = choreForm.querySelector('[data-assign-start-hint]');
    const memberCheckboxes = [
      ...choreForm.querySelectorAll('[data-assign-group="multi"] input[name="member_ids"]'),
    ];
    let assignmentTouched = !choreForm.hasAttribute('data-is-new');
    let preferredStartMemberId =
      assignStartSelect?.getAttribute('data-initial-member') || assignStartSelect?.value || '';

    const setSectionHidden = (el, shouldHide) => {
      if (!el) return;
      el.hidden = shouldHide;
      el.querySelectorAll('input, select, textarea').forEach((control) => {
        control.disabled = shouldHide;
      });
    };

    const syncChoreForm = () => {
      const schedVal = schedSelect?.value || 'daily';
      const isWeekly = schedVal === 'every_n_weeks';
      const isBonus = schedVal === 'bonus';
      const isScheduled = schedVal === 'daily' || isWeekly;

      // 1. Outer schedule sections
      setSectionHidden(choreForm.querySelector('[data-sched-group="daily"]'), schedVal !== 'daily');
      setSectionHidden(choreForm.querySelector('[data-sched-group="every_n_weeks"]'), !isWeekly);
      setSectionHidden(
        choreForm.querySelector('[data-sched-group="trigger"]'),
        schedVal !== 'trigger'
      );
      setSectionHidden(choreForm.querySelector('[data-bonus-only]'), !isBonus);
      setSectionHidden(choreForm.querySelector('[data-regular-only]'), isBonus);

      // 2. Nested schedule controls
      const rawInterval = Number(intervalInput?.value || 1);
      const interval =
        Number.isFinite(rawInterval) && rawInterval > 0 ? Math.floor(rawInterval) : 1;
      const showWeekOffset = isWeekly && interval > 1;
      if (weekOffsetInput) {
        weekOffsetInput.max = String(Math.max(0, interval - 1));
        if (interval <= 1) weekOffsetInput.value = '0';
      }
      setSectionHidden(choreForm.querySelector('[data-week-offset-field]'), !showWeekOffset);

      // 3. Nested overdue & reminder controls
      setSectionHidden(
        choreForm.querySelector('[data-ha-action-field]'),
        isBonus || !haWebhookToggle?.checked
      );
      setSectionHidden(choreForm.querySelector('[data-scheduled-only]'), isBonus || !isScheduled);

      // 4. Assignment sections
      if (assignSelect) {
        const assignVal = assignSelect.value;
        const isRotate = assignVal === 'rotate_weekly';
        const isTurnBased = isRotate || assignVal === 'alternate';
        setSectionHidden(
          choreForm.querySelector('[data-assign-group="single"]'),
          assignVal !== 'member'
        );
        setSectionHidden(
          choreForm.querySelector('[data-assign-group="multi"]'),
          assignVal === 'member' || assignVal === 'any_child'
        );

        const checkedMembers = memberCheckboxes
          .filter((cb) => cb.checked)
          .map((cb) => ({
            id: cb.value,
            name: cb.closest('label')?.querySelector('span')?.textContent?.trim() || cb.value,
          }));

        if (assignStartSelect) {
          const currentVal = assignStartSelect.value;
          assignStartSelect.replaceChildren();
          for (const member of checkedMembers) {
            const option = document.createElement('option');
            option.value = member.id;
            option.textContent = member.name;
            assignStartSelect.appendChild(option);
          }

          const checkedIds = new Set(checkedMembers.map((m) => m.id));
          if (preferredStartMemberId && checkedIds.has(preferredStartMemberId)) {
            assignStartSelect.value = preferredStartMemberId;
          } else if (currentVal && checkedIds.has(currentVal)) {
            assignStartSelect.value = currentVal;
            preferredStartMemberId = currentVal;
          } else if (checkedMembers.length > 0) {
            assignStartSelect.value = checkedMembers[0].id;
            preferredStartMemberId = checkedMembers[0].id;
          } else {
            preferredStartMemberId = '';
          }
        }

        if (assignStartLabel) {
          assignStartLabel.textContent = isRotate ? 'Assigned this week' : 'Up next';
        }
        if (assignStartHint) {
          assignStartHint.textContent = isRotate
            ? 'Rotates to the next checked member each Monday.'
            : 'Takes the current or next turn, then alternates through the checked members.';
        }

        setSectionHidden(assignStartGroup, !(isTurnBased && checkedMembers.length >= 2));
        setSectionHidden(
          choreForm.querySelector('[data-assign-group="any_child"]'),
          assignVal !== 'any_child'
        );
      }
    };

    assignSelect?.addEventListener('change', () => {
      assignmentTouched = true;
      syncChoreForm();
    });

    assignStartSelect?.addEventListener('change', () => {
      preferredStartMemberId = assignStartSelect.value;
    });

    for (const cb of memberCheckboxes) {
      cb.addEventListener('change', syncChoreForm);
    }

    schedSelect?.addEventListener('change', () => {
      if (!assignmentTouched && assignSelect) {
        if (schedSelect.value === 'bonus') {
          assignSelect.value = 'any_child';
        } else if (assignSelect.value === 'any_child') {
          assignSelect.value = 'member';
        }
      }
      syncChoreForm();
    });

    haWebhookToggle?.addEventListener('change', syncChoreForm);
    intervalInput?.addEventListener('input', syncChoreForm);
    intervalInput?.addEventListener('change', syncChoreForm);
    syncChoreForm();

    // Live 4-week preview refresh (no initial fetch; SSR renders initial state)
    const previewSection = document.querySelector('[data-chore-preview]');
    const previewCountEl = previewSection?.querySelector('[data-chore-preview-count]');
    const previewNoticeEl = previewSection?.querySelector('[data-chore-preview-notice]');
    const previewTableWrap = previewSection?.querySelector('[data-chore-preview-table-wrap]');
    const previewBody = previewSection?.querySelector('tbody');
    const previewFieldNames = new Set([
      'schedule_type',
      'days',
      'daily_appears',
      'daily_due',
      'interval',
      'week_offset',
      'weekly_appears_day',
      'weekly_appears_time',
      'weekly_due_day',
      'weekly_due_time',
      'assignment_type',
      'member_id',
      'member_ids',
      'assign_start_member',
    ]);
    let previewTimer = null;
    let previewAbort = null;
    let previewSeq = 0;

    const renderPreview = ({ hidden, rows = [], notice = null }) => {
      if (!previewSection) return;
      if (hidden) {
        previewSection.hidden = true;
        return;
      }
      previewSection.hidden = false;
      if (previewNoticeEl) {
        previewNoticeEl.hidden = !notice;
        previewNoticeEl.textContent = notice || '';
      }
      if (previewBody) {
        const frag = document.createDocumentFragment();
        for (const row of rows) {
          const tr = document.createElement('tr');
          for (const val of [row.date, row.assignee, row.appears, row.due]) {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          }
          frag.appendChild(tr);
        }
        previewBody.replaceChildren(frag);
      }
      if (previewTableWrap) {
        previewTableWrap.hidden = rows.length === 0;
      }
      if (previewCountEl) {
        previewCountEl.textContent =
          rows.length > 0 ? `${rows.length} occurrence${rows.length === 1 ? '' : 's'}` : '';
      }
    };

    const fetchChorePreview = async () => {
      if (!previewSection) return;
      const schedVal = schedSelect?.value || 'daily';
      if (schedVal === 'bonus' || schedVal === 'trigger') {
        if (previewAbort) previewAbort.abort();
        previewAbort = null;
        if (previewTimer) window.clearTimeout(previewTimer);
        previewTimer = null;
        renderPreview({ hidden: true });
        return;
      }

      const seq = ++previewSeq;
      if (previewAbort) previewAbort.abort();
      const controller = new AbortController();
      previewAbort = controller;

      const params = new URLSearchParams(new FormData(choreForm));
      const choreId = choreForm.getAttribute('data-chore-id');
      if (choreId) {
        params.set('chore_id', choreId);
      }

      try {
        const res = await fetch('/admin/chores/preview', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          },
          body: params.toString(),
          signal: controller.signal,
        });
        if (seq !== previewSeq) return;
        if (!res.ok) {
          if (previewNoticeEl) {
            previewNoticeEl.hidden = false;
            previewNoticeEl.textContent = 'Could not refresh preview.';
          }
          return;
        }
        const data = await res.json();
        if (seq !== previewSeq) return;
        renderPreview(data);
      } catch (err) {
        if (err?.name === 'AbortError' || seq !== previewSeq) return;
        if (previewNoticeEl) {
          previewNoticeEl.hidden = false;
          previewNoticeEl.textContent = 'Could not refresh preview.';
        }
      }
    };

    const schedulePreviewRefresh = (delayMs = 60) => {
      if (!previewSection) return;
      if (previewTimer) window.clearTimeout(previewTimer);
      previewTimer = null;
      const schedVal = schedSelect?.value || 'daily';
      if (schedVal === 'bonus' || schedVal === 'trigger') {
        if (previewAbort) previewAbort.abort();
        previewAbort = null;
        previewSeq += 1;
        renderPreview({ hidden: true });
        return;
      }
      previewTimer = window.setTimeout(fetchChorePreview, delayMs);
    };

    if (previewSection) {
      choreForm.addEventListener('change', (e) => {
        if (previewFieldNames.has(e.target?.name)) {
          schedulePreviewRefresh(40);
        }
      });
      choreForm.addEventListener('input', (e) => {
        const target = e.target;
        if (
          previewFieldNames.has(target?.name) &&
          target.tagName === 'INPUT' &&
          target.type !== 'checkbox'
        ) {
          schedulePreviewRefresh(150);
        }
      });
    }
  }

  // 5. Progress Ring (<progress class="ds-ring"> + conic-gradient) & App Badge
  const meHero = document.querySelector('[data-me-page]');
  const ringEl = document.querySelector('[data-progress-ring]');
  const ringWrap = document.querySelector('[data-ring-wrap]');
  const remEl = document.querySelector('[data-ring-remaining]');
  const totalEl = document.querySelector('[data-ring-total]');

  if (ringEl && ringWrap) {
    const syncRingValue = () => {
      ringWrap.style.setProperty('--value', ringEl.getAttribute('value') || '0');
    };
    syncRingValue();
    const observer = new MutationObserver(syncRingValue);
    observer.observe(ringEl, { attributes: true, attributeFilter: ['value'] });
  }

  const updateBadge = (count) => {
    if (!('setAppBadge' in navigator)) return;
    if (count > 0) {
      navigator.setAppBadge(count).catch(() => {});
    } else if ('clearAppBadge' in navigator) {
      navigator.clearAppBadge().catch(() => {});
    }
  };

  const updateProgressRing = (remaining, total, hasOverdue) => {
    const pct = total > 0 ? Math.round(((total - remaining) / total) * 100) : 100;
    if (ringEl) {
      ringEl.setAttribute('value', String(pct));
      ringEl.setAttribute('aria-valuetext', `${remaining} of ${total} left`);
    }
    if (remEl) remEl.textContent = String(remaining);
    if (totalEl) totalEl.textContent = String(total);
    if (ringWrap) {
      ringWrap.style.setProperty('--value', String(pct));
      ringWrap.classList.toggle('is-overdue', Boolean(hasOverdue));
      ringWrap.classList.toggle('is-clear', !hasOverdue && remaining === 0);
    }
    updateBadge(remaining);
  };

  if (meHero) {
    updateBadge(Number(meHero.getAttribute('data-outstanding') || 0));
  }

  // 6. Optimistic Tick -> Toast + Recently Completed / Waiting Check List
  const toastEl = document.getElementById('toast-region');
  const recentSection = document.getElementById('recently-completed-section');
  const recentList = document.getElementById('recently-completed-list');
  const recentCountEl = document.querySelector('[data-recent-count]');
  const waitingSection = document.getElementById('waiting-check-section');
  const waitingList = document.getElementById('waiting-check-list');
  const waitingCountEl = document.querySelector('[data-waiting-count]');
  let toastTimer = null;

  const updateHeaderBadge = (count, hasOverdue) => {
    const link = document.querySelector('[data-header-me-link]');
    if (!link) return;
    link.setAttribute('aria-label', `My Chores: ${count} outstanding`);
    link.setAttribute('title', `My Chores (${count} outstanding)`);
    let badge = link.querySelector('[data-header-badge]');
    if (count > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'corner-badge';
        badge.setAttribute('data-header-badge', '');
        link.appendChild(badge);
      }
      badge.textContent = String(count);
      badge.classList.toggle('is-overdue', Boolean(hasOverdue));
    } else if (badge) {
      badge.remove();
    }
  };

  const updateLockPill = (locked) => {
    const pill = document.querySelector('[data-lock-pill]');
    if (!pill) return;
    pill.classList.toggle('is-locked', Boolean(locked));
    pill.classList.toggle('is-unlocked', !locked);
    pill.textContent = locked ? '🔒 Devices locked' : '🔓 Devices unlocked';
  };

  const syncMeSectionCounts = () => {
    const overdueSection = document.querySelector('[data-overdue-section]');
    const overdueCountEl = document.querySelector('[data-overdue-count]');
    const overdueList = document.querySelector('[data-overdue-list]');
    if (overdueList && overdueCountEl) {
      const cnt = overdueList.querySelectorAll('.chore-row').length;
      overdueCountEl.textContent = String(cnt);
      if (overdueSection && cnt === 0) overdueSection.hidden = true;
    }

    const todayList = document.querySelector('[data-today-list]');
    const todayCountEl = document.querySelector('[data-today-count]');
    if (todayList && todayCountEl) {
      todayCountEl.textContent = String(todayList.querySelectorAll('.chore-row').length);
    }

    const weekList = document.querySelector('[data-week-list]');
    const weekCountEl = document.querySelector('[data-week-count]');
    const weekSection = document.querySelector('[data-week-section]');
    if (weekList && weekCountEl) {
      const cnt = weekList.querySelectorAll('.chore-row').length;
      weekCountEl.textContent = String(cnt);
      if (weekSection && cnt === 0) weekSection.hidden = true;
    }
  };

  const initialBonusIds = meHero?.getAttribute('data-bonus-ids') || '';

  const dismissStaleBonusNotifications = (activeIdsStr) => {
    if (!('serviceWorker' in navigator)) return;
    const activeIds = new Set(
      String(activeIdsStr || '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    );
    navigator.serviceWorker.ready
      .then((reg) => reg.getNotifications?.())
      .then((notifications) => {
        if (!notifications) return;
        for (const n of notifications) {
          const match = /^bonus-offer-(\d+)$/.exec(n.tag || '');
          if (match && !activeIds.has(match[1])) {
            n.close();
          }
        }
      })
      .catch(() => {});
  };

  if (meHero) {
    dismissStaleBonusNotifications(initialBonusIds);
  }

  const syncMeSummary = async () => {
    try {
      const res = await fetch('/me/summary.json');
      if (!res.ok) return;
      const data = await res.json();
      updateProgressRing(data.outstandingCount, data.totalForRing, data.overdue > 0);
      updateLockPill(data.locked);
      updateHeaderBadge(data.outstandingCount, data.overdue > 0);
      if (data.weeklyScore) {
        const scoreValEl = document.querySelector('[data-weekly-score-value]');
        if (scoreValEl) {
          scoreValEl.textContent =
            data.weeklyScore.finalScore != null ? `${data.weeklyScore.finalScoreText}★` : '—';
          scoreValEl.classList.toggle(
            'is-boosted',
            data.weeklyScore.finalScore != null && data.weeklyScore.finalScore > 5
          );
        }
        const meterEl = document.querySelector('[data-weekly-score] meter.rating');
        if (meterEl) {
          const mv = String(data.weeklyScore.meterValue ?? 0);
          meterEl.setAttribute('value', mv);
          meterEl.style.setProperty('--control-value', mv);
        }
      }
      const nextBonusIds = Array.isArray(data.availableBonusOfferIds)
        ? data.availableBonusOfferIds.join(',')
        : '';
      dismissStaleBonusNotifications(nextBonusIds);
      if (
        Array.isArray(data.availableBonusOfferIds) &&
        nextBonusIds !== initialBonusIds &&
        !document.querySelector('dialog[open]')
      ) {
        window.location.reload();
      }
    } catch {
      // ignore transient network errors
    }
  };

  const undoOccurrence = async (occId) => {
    const res = await fetch(`/api/occurrences/${occId}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (res.ok) {
      window.location.reload();
    }
    return res.ok;
  };

  const showUndoToast = (occId, title, isApproval) => {
    if (!toastEl) return;
    if (toastTimer) clearTimeout(toastTimer);
    toastEl.textContent = '';
    const msg = document.createElement('span');
    msg.textContent = isApproval ? `👀 Sent for check: ${title}` : `✅ Done: ${title}`;
    toastEl.appendChild(msg);

    if (!isApproval) {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'btn btn-secondary btn-sm';
      undoBtn.textContent = 'Not done';
      undoBtn.addEventListener('click', () => {
        undoOccurrence(occId);
      });
      toastEl.appendChild(undoBtn);
    }

    toastEl.hidden = false;
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastTimer = null;
    }, 10000);
  };

  const appendWaitingCheck = (occId, title, icon, dueMeta) => {
    if (!waitingSection || !waitingList) return;
    const li = document.createElement('li');
    li.className = 'chore-row is-pending';
    li.setAttribute('data-occ-id', occId);

    const main = document.createElement('div');
    main.className = 'chore-main';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'chore-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.textContent = icon || '👀';

    const textWrap = document.createElement('div');
    const titleDiv = document.createElement('div');
    titleDiv.className = 'chore-title';
    titleDiv.textContent = title;
    const metaDiv = document.createElement('div');
    metaDiv.className = 'chore-meta';
    metaDiv.textContent = dueMeta ? `Submitted · ${dueMeta}` : 'Submitted just now';

    textWrap.append(titleDiv, metaDiv);
    main.append(iconSpan, textWrap);

    const badge = document.createElement('span');
    badge.className = 'badge badge-warn';
    badge.textContent = 'Waiting 👀';

    li.append(main, badge);
    waitingList.prepend(li);
    waitingSection.hidden = false;
    if (waitingCountEl) {
      waitingCountEl.textContent = String(Number(waitingCountEl.textContent || 0) + 1);
    }
  };

  const appendRecentlyCompleted = (occId, title, csrfToken) => {
    if (!recentSection || !recentList) return;
    const li = document.createElement('li');
    li.className = 'chore-row is-done';
    li.setAttribute('data-occ-id', occId);

    const main = document.createElement('div');
    main.className = 'chore-main';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'chore-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.textContent = '✅';

    const textWrap = document.createElement('div');
    const titleDiv = document.createElement('div');
    titleDiv.className = 'chore-title';
    titleDiv.textContent = title;
    const metaDiv = document.createElement('div');
    metaDiv.className = 'chore-meta';
    metaDiv.textContent = 'Completed just now';

    textWrap.append(titleDiv, metaDiv);
    main.append(iconSpan, textWrap);

    const form = document.createElement('form');
    form.action = `/me/occurrences/${occId}/undo`;
    form.method = 'post';
    form.setAttribute('data-undo-form', '');

    if (csrfToken) {
      const csrfInput = document.createElement('input');
      csrfInput.type = 'hidden';
      csrfInput.name = '_csrf';
      csrfInput.value = csrfToken;
      form.appendChild(csrfInput);
    }

    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.className = 'btn btn-secondary btn-sm';
    btn.textContent = 'Not done';
    form.appendChild(btn);

    li.append(main, form);
    recentList.prepend(li);
    recentSection.hidden = false;
    if (recentCountEl) {
      recentCountEl.textContent = String(Number(recentCountEl.textContent || 0) + 1);
    }
  };

  document.addEventListener('submit', async (e) => {
    const undoForm = e.target.closest('[data-undo-form]');
    if (undoForm) {
      const row = undoForm.closest('[data-occ-id]');
      const occId = row?.getAttribute('data-occ-id');
      if (!occId) return;
      e.preventDefault();
      try {
        const ok = await undoOccurrence(occId);
        if (!ok) undoForm.submit();
      } catch {
        undoForm.submit();
      }
      return;
    }

    const form = e.target.closest('[data-done-form]');
    if (!form) return;
    e.preventDefault();

    const row = form.closest('[data-occ-id]');
    const occId = row?.getAttribute('data-occ-id');
    const title = row?.querySelector('.chore-title')?.textContent || 'Chore';
    const icon = row?.querySelector('.chore-icon')?.textContent || '👀';
    const dueMeta = row?.querySelector('.chore-meta')?.textContent?.trim() || '';
    const csrfToken = form.querySelector('input[name="_csrf"]')?.value || '';
    if (!occId) {
      form.submit();
      return;
    }

    try {
      const res = await fetch(`/api/occurrences/${occId}/done`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ via: 'app' }),
      });
      if (!res.ok) {
        form.submit();
        return;
      }
      const data = await res.json();
      const isApproval = data.occurrence?.status === 'pending_approval';
      row.remove();
      syncMeSectionCounts();
      showUndoToast(occId, title, isApproval);

      if (isApproval) {
        appendWaitingCheck(occId, title, icon, dueMeta);
      } else {
        appendRecentlyCompleted(occId, title, csrfToken);
        const currentRemaining = Number(remEl?.textContent || 0);
        const currentTotal = Number(totalEl?.textContent || 0);
        const nextRemaining = Math.max(0, currentRemaining - 1);
        const remainingOverdue = document.querySelectorAll('.chore-row.is-overdue').length > 0;
        updateProgressRing(nextRemaining, currentTotal, remainingOverdue);
        updateHeaderBadge(nextRemaining, remainingOverdue);
      }
      syncMeSummary();
    } catch {
      form.submit();
    }
  });

  // 7. Web Push Subscribe (per-device), Test Push Dismissal, & PWA Install Banner
  const isStandalone = () =>
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  const isIos = () =>
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const decodeVapidKey = (vapidKey) => {
    const padding = '='.repeat((4 - (vapidKey.length % 4)) % 4);
    const base64 = (vapidKey + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const appServerKey = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) {
      appServerKey[i] = rawData.charCodeAt(i);
    }
    return appServerKey;
  };

  const pushBanners = document.querySelectorAll('[data-push-banner]');
  if (pushBanners.length > 0) {
    const pushSupported =
      'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;

    for (const banner of pushBanners) {
      const btn = banner.querySelector('[data-enable-push]');
      const statusEl = banner.nextElementSibling?.matches('[data-push-status]')
        ? banner.nextElementSibling
        : null;
      const setStatus = (msg) => {
        if (!statusEl) return;
        statusEl.textContent = msg || '';
        if (msg) statusEl.removeAttribute('hidden');
        else statusEl.setAttribute('hidden', '');
      };

      if (!pushSupported) {
        if (isIos() && !isStandalone()) {
          banner.removeAttribute('hidden');
          btn?.addEventListener('click', () => {
            setStatus(
              'On iPhone/iPad, tap Share → Add to Home Screen, then open Chores from your Home Screen to enable notifications.'
            );
          });
        } else {
          banner.setAttribute('hidden', '');
        }
        continue;
      }

      const hasServerSub = banner.getAttribute('data-has-server-sub') === 'true';
      navigator.serviceWorker.ready
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => {
          if (sub && Notification.permission === 'granted' && hasServerSub) {
            banner.setAttribute('hidden', '');
            document.querySelector('[data-push-test-bar]')?.removeAttribute('hidden');
          } else {
            banner.removeAttribute('hidden');
            if (Notification.permission === 'denied') {
              setStatus('Notifications are blocked in your browser settings for this site.');
            }
          }
        })
        .catch(() => {});

      btn?.addEventListener('click', async () => {
        btn.disabled = true;
        setStatus('');
        try {
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') {
            setStatus(
              perm === 'denied'
                ? 'Notifications are blocked in your browser settings for this site.'
                : 'Notification permission was dismissed.'
            );
            btn.disabled = false;
            return;
          }

          const vapidKey = btn.getAttribute('data-vapid');
          if (!vapidKey) {
            setStatus('VAPID public key is not configured.');
            btn.disabled = false;
            return;
          }

          const reg = await navigator.serviceWorker.ready;
          let sub = await reg.pushManager.getSubscription();
          if (!sub) {
            sub = await reg.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: decodeVapidKey(vapidKey),
            });
          }

          const res = await fetch('/api/push/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sub.toJSON()),
          });
          if (!res.ok) {
            setStatus('Failed to save push subscription on the server. Please try again.');
            btn.disabled = false;
            return;
          }

          if (banner.getAttribute('data-reload-on-subscribe') === 'true') {
            window.location.href = '/admin/settings?push_msg=Notifications+enabled+on+this+device.';
            return;
          }
          banner.setAttribute('hidden', '');
          document.querySelector('[data-push-test-bar]')?.removeAttribute('hidden');
          setStatus('✅ Notifications enabled on this device.');
        } catch {
          setStatus('Could not enable notifications on this device.');
          btn.disabled = false;
        }
      });
    }
  }

  document.addEventListener('submit', (e) => {
    const respondForm = e.target.closest('[data-test-push-respond]');
    if (!respondForm || !('serviceWorker' in navigator)) return;
    const testId = respondForm.getAttribute('data-test-push-respond');
    if (!testId) return;
    navigator.serviceWorker.ready
      .then((reg) => reg.getNotifications?.({ tag: `test-push-${testId}` }))
      .then((list) => list?.forEach((n) => n.close()))
      .catch(() => {});
  });

  const installBanner = document.getElementById('install-banner');
  const installBtn = document.getElementById('install-app-btn');
  const installDismissBtn = document.getElementById('install-dismiss-btn');
  const installTextEl = installBanner?.querySelector('[data-install-text]');
  const INSTALL_DISMISSED_KEY = 'chores_install_dismissed';

  if (installBanner && installDismissBtn) {
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(INSTALL_DISMISSED_KEY) === '1';
    } catch {
      dismissed = false;
    }

    let deferredPrompt = null;
    if (!isStandalone() && !dismissed) {
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPrompt = e;
        installBtn?.removeAttribute('hidden');
        installBanner.removeAttribute('hidden');
      });

      installBtn?.addEventListener('click', async () => {
        if (!deferredPrompt) return;
        deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice.catch(() => null);
        if (choice?.outcome === 'accepted') {
          installBanner.setAttribute('hidden', '');
        }
        deferredPrompt = null;
      });

      window.addEventListener('appinstalled', () => {
        installBanner.setAttribute('hidden', '');
        deferredPrompt = null;
      });

      if (isIos()) {
        if (installTextEl) {
          installTextEl.textContent =
            '📲 Install Chores: tap Share → Add to Home Screen, then open it from your Home Screen for push notifications.';
        }
        installBanner.removeAttribute('hidden');
      }
    }

    installDismissBtn.addEventListener('click', () => {
      installBanner.setAttribute('hidden', '');
      try {
        localStorage.setItem(INSTALL_DISMISSED_KEY, '1');
      } catch {
        // ignore storage errors
      }
    });
  }

  // 8. 20s polling while visible + 1s trigger countdown ticker
  const adminPage = document.querySelector('[data-admin-page]');
  if (meHero || adminPage) {
    let timer = null;
    const initialQcCount = Number(adminPage?.getAttribute('data-qc-count') || 0);
    const initialUnratedCount = Number(adminPage?.getAttribute('data-unrated-count') || 0);
    const initialBonusSig = adminPage?.getAttribute('data-bonus-sig') || '';
    const initialRunsSig = adminPage?.getAttribute('data-runs-sig') || '';

    const canReloadDashboard = () => {
      if (document.querySelector('dialog[open]')) return false;
      const active = document.activeElement;
      if (active && active.matches('input, textarea, select')) return false;
      return true;
    };

    const updateAdminMemberRow = (m) => {
      const row = document.querySelector(`.member-status-row[data-member-id="${m.id}"]`);
      if (!row) return;
      const right = row.querySelector('[data-member-right]');
      const scoreEl = row.querySelector('[data-member-score]');
      if (scoreEl && typeof m.weeklyScoreText === 'string') {
        scoreEl.textContent = `⭐ ${m.weeklyScoreText}`;
        scoreEl.classList.toggle('is-boosted', m.weeklyScore != null && m.weeklyScore > 5);
      }
      const countEl = row.querySelector('[data-member-outstanding]');
      if (countEl) countEl.textContent = `${m.outstanding} left`;

      const lockEl = row.querySelector('[data-member-lock]');
      const chevronEl = row.querySelector('.member-row-chevron');
      const insertBeforeEl = lockEl || chevronEl || null;

      let overdueEl = row.querySelector('[data-member-overdue]');
      if (m.overdue > 0) {
        if (!overdueEl && right) {
          overdueEl = document.createElement('span');
          overdueEl.className = 'badge badge-danger';
          overdueEl.setAttribute('data-member-overdue', '');
          const qcEl = row.querySelector('[data-member-qc]');
          right.insertBefore(overdueEl, qcEl || insertBeforeEl);
        }
        if (overdueEl) overdueEl.textContent = `${m.overdue} overdue`;
      } else if (overdueEl) {
        overdueEl.remove();
      }

      let qcEl = row.querySelector('[data-member-qc]');
      if (m.pendingApproval > 0) {
        if (!qcEl && right) {
          qcEl = document.createElement('span');
          qcEl.className = 'badge badge-warn';
          qcEl.setAttribute('data-member-qc', '');
          right.insertBefore(qcEl, insertBeforeEl);
        }
        if (qcEl) qcEl.textContent = `${m.pendingApproval} QC`;
      } else if (qcEl) {
        qcEl.remove();
      }

      if (lockEl) {
        lockEl.classList.toggle('is-locked', Boolean(m.locked));
        lockEl.classList.toggle('is-unlocked', !m.locked);
        const label = m.locked ? 'Devices locked' : 'Devices unlocked';
        lockEl.setAttribute('aria-label', label);
        lockEl.setAttribute('title', m.lastResult ? `${label} · HA: ${m.lastResult}` : label);
        lockEl.textContent = m.locked ? '🔒' : '🔓';
      }
    };

    const poll = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        if (meHero) {
          await syncMeSummary();
        } else if (adminPage) {
          const res = await fetch('/admin/summary.json');
          if (!res.ok) return;
          const data = await res.json();
          if (Array.isArray(data.members)) {
            data.members.forEach(updateAdminMemberRow);
          }
          const runsSig = Array.isArray(data.activeRuns)
            ? data.activeRuns.map((r) => `${r.id}:${r.status}`).join(',')
            : '';
          const bonusSig =
            typeof data.activeBonusOffersSig === 'string' ? data.activeBonusOffersSig : '';
          if (
            (data.qcCount !== initialQcCount ||
              data.unratedCount !== initialUnratedCount ||
              bonusSig !== initialBonusSig ||
              runsSig !== initialRunsSig) &&
            canReloadDashboard()
          ) {
            window.location.reload();
          }
        }
      } catch {
        // ignore transient network errors
      }
    };

    const startPolling = () => {
      if (timer) clearInterval(timer);
      timer = setInterval(poll, 20000);
    };

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        poll();
        startPolling();
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    });
    startPolling();

    const countdownEls = document.querySelectorAll('[data-countdown]');
    if (countdownEls.length > 0) {
      let triggeredZero = false;
      setInterval(() => {
        for (const el of countdownEls) {
          const current = Number(el.getAttribute('data-countdown') || 0);
          const next = Math.max(0, current - 1);
          el.setAttribute('data-countdown', String(next));
          el.textContent =
            next >= 3600
              ? `${Math.ceil(next / 3600)}h`
              : next >= 60
                ? `${Math.ceil(next / 60)}m`
                : `${next}s`;
          if (next === 0 && current > 0 && !triggeredZero) {
            triggeredZero = true;
            poll();
          }
        }
      }, 1000);
    }
  }

  // 9. Admin Member Switcher Dropdown
  const memberSwitcher = document.querySelector('[data-member-switcher]');
  if (memberSwitcher) {
    memberSwitcher.addEventListener('change', () => {
      if (memberSwitcher.value) {
        window.location.href = `/admin/members/${memberSwitcher.value}/chores`;
      }
    });
  }

  // 10. Setup Wizard: + Add another member row
  const addMemberBtn = document.querySelector('[data-add-setup-member]');
  const setupMembersContainer = document.getElementById('setup-extra-members');
  if (addMemberBtn && setupMembersContainer) {
    addMemberBtn.addEventListener('click', () => {
      const rows = setupMembersContainer.querySelectorAll('[data-setup-member-row]');
      const nextIdx = rows.length;
      const template = rows[0]?.cloneNode(true);
      if (!template) return;

      const cb = template.querySelector('input[name="extra_enabled"]');
      if (cb) {
        cb.value = String(nextIdx);
        cb.checked = true;
      }
      const labelSpan = template.querySelector('.checkbox-row span');
      if (labelSpan) labelSpan.textContent = 'Include new member';

      template.querySelectorAll('input').forEach((input) => {
        if (input.name === 'extra_enabled') return;
        if (input.name === 'extra_emoji') input.value = '🙂';
        else if (input.name === 'extra_colour') input.value = '#3b82f6';
        else input.value = '';
      });
      const roleSelect = template.querySelector('select[name="extra_role"]');
      if (roleSelect) roleSelect.value = 'child';

      setupMembersContainer.appendChild(template);
    });
  }

  // 10. Accessible :user-invalid ARIA sync (Modern Web Guidance)
  const syncAria = (el) => {
    if (!el.matches?.('input, select, textarea')) return;
    const invalid = el.matches(':user-invalid');
    el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    const errorId = el.dataset?.error;
    if (errorId) {
      const ids = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== errorId);
      if (invalid) ids.push(errorId);
      if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
      else el.removeAttribute('aria-describedby');
    }
  };

  document.querySelectorAll('input, select, textarea').forEach(syncAria);
  document.addEventListener('blur', (e) => syncAria(e.target), true);
  document.addEventListener('input', (e) => {
    if (e.target.hasAttribute?.('aria-invalid')) syncAria(e.target);
  });
  document.addEventListener('invalid', (e) => syncAria(e.target), true);
  // 11. Star Rating sync, hover preview, and typed attr() fallback (Modern Web Guidance)
  const syncRatingControl = (range) => {
    range.style.setProperty('--control-value', range.value);
    range.setAttribute('aria-valuetext', `${range.value} out of ${range.max || 5} stars`);
    const output = range.closest('.rating-input-wrap')?.querySelector('[data-rating-output]');
    if (output) output.textContent = `${range.value}★`;
  };

  for (const range of document.querySelectorAll('input[type="range"].rating[data-rating-input]')) {
    syncRatingControl(range);
    range.addEventListener('input', () => syncRatingControl(range));

    const clearPreview = () => range.style.removeProperty('--pointer-x');
    range.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch' || range.disabled) return;
      const { left, right, width } = range.getBoundingClientRect();
      if (!width) return;
      const x =
        getComputedStyle(range).direction === 'rtl' ? right - event.clientX : event.clientX - left;
      range.style.setProperty('--pointer-x', String(Math.min(1, Math.max(0, x / width))));
    });
    for (const type of ['pointerleave', 'pointercancel', 'blur', 'input']) {
      range.addEventListener(type, clearPreview);
    }
    window.addEventListener('blur', clearPreview);
  }

  if (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    !CSS.supports('width', 'attr(value type(<number>), 0)')
  ) {
    const attrProps = { min: '--min', max: '--max', step: '--step', value: '--control-value' };
    const syncAttrs = (el) => {
      for (const [name, prop] of Object.entries(attrProps)) {
        if (el.hasAttribute(name)) el.style.setProperty(prop, el[name]);
      }
    };
    const ratingObserver = new MutationObserver((records) => {
      for (const record of records) syncAttrs(record.target);
    });
    for (const el of document.querySelectorAll('meter.rating, input[type="range"].rating')) {
      syncAttrs(el);
      ratingObserver.observe(el, { attributes: true, attributeFilter: Object.keys(attrProps) });
    }
  }

  // 12. Add Member optional child password & One-Time Sign-In QR / Code Dialog
  const memberRoleSelect = document.getElementById('m-role');
  const memberPwdInput = document.getElementById('m-pwd');
  const memberPwdHint = document.querySelector('[data-member-pwd-hint]');
  if (memberRoleSelect && memberPwdInput) {
    const syncMemberPwdRequirement = () => {
      const isParent = memberRoleSelect.value === 'parent';
      memberPwdInput.required = isParent;
      memberPwdInput.placeholder = isParent
        ? '12+ characters required'
        : 'Leave blank for QR/code only';
      if (memberPwdHint) {
        memberPwdHint.textContent = isParent ? '12+ chars required' : 'optional for child';
      }
    };
    memberRoleSelect.addEventListener('change', syncMemberPwdRequirement);
    syncMemberPwdRequirement();
  }

  const qrDialog = document.getElementById('member-qr-dialog');
  if (qrDialog && typeof qrDialog.showModal === 'function') {
    const qrTitleEl = document.getElementById('member-qr-dialog-title');
    const qrErrorEl = qrDialog.querySelector('[data-qr-error]');
    const qrContentEl = qrDialog.querySelector('[data-qr-content]');
    const qrImgEl = qrDialog.querySelector('[data-qr-img]');
    const qrCodeEl = qrDialog.querySelector('[data-qr-code]');
    const qrCountdownEl = qrDialog.querySelector('[data-qr-countdown]');
    const qrCopyBtn = qrDialog.querySelector('[data-qr-copy]');
    const qrRegenBtn = qrDialog.querySelector('[data-qr-regenerate]');
    let activeQrForm = null;
    let activeQrUrl = '';
    let countdownTimer = null;
    let copyTimer = null;

    const clearCountdown = () => {
      if (countdownTimer) {
        window.clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };

    const startCountdown = (expiresAtIso) => {
      clearCountdown();
      const targetMs = Date.parse(expiresAtIso);
      const update = () => {
        if (!qrCountdownEl || Number.isNaN(targetMs)) return;
        const remainingSec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
        if (remainingSec <= 0) {
          qrCountdownEl.textContent = 'Expired — generate a new code.';
          clearCountdown();
          return;
        }
        const mins = Math.floor(remainingSec / 60);
        const secs = remainingSec % 60;
        qrCountdownEl.textContent = `Expires in ${mins}:${String(secs).padStart(2, '0')} · Single use (QR or code)`;
      };
      update();
      countdownTimer = window.setInterval(update, 1000);
    };

    const requestMemberQr = async (form) => {
      activeQrForm = form;
      const memberName = form.getAttribute('data-member-name') || 'child';
      if (qrTitleEl) qrTitleEl.textContent = `Sign-in QR for ${memberName}`;
      if (qrErrorEl) {
        qrErrorEl.hidden = true;
        qrErrorEl.textContent = '';
      }
      if (qrCopyBtn) qrCopyBtn.disabled = true;
      if (qrRegenBtn) qrRegenBtn.disabled = true;

      try {
        const params = new URLSearchParams(new FormData(form));
        const res = await fetch(form.action, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          },
          body: params.toString(),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          clearCountdown();
          if (qrContentEl) qrContentEl.hidden = true;
          if (qrErrorEl) {
            qrErrorEl.hidden = false;
            qrErrorEl.textContent = data.error || 'Could not generate sign-in QR code.';
          }
          if (!qrDialog.open) qrDialog.showModal();
          return;
        }

        activeQrUrl = data.qrUrl || '';
        if (qrTitleEl) {
          qrTitleEl.textContent = `Sign-in QR for ${data.memberEmoji ? `${data.memberEmoji} ` : ''}${data.memberName}`;
        }
        if (qrContentEl) qrContentEl.hidden = false;
        if (qrImgEl) {
          qrImgEl.src = data.qrDataUrl;
          qrImgEl.alt = `One-time sign-in QR code for ${data.memberName}`;
        }
        if (qrCodeEl) qrCodeEl.textContent = data.code || '';
        if (qrCopyBtn) {
          qrCopyBtn.textContent = 'Copy link';
          qrCopyBtn.disabled = !activeQrUrl;
        }
        startCountdown(data.expiresAt);
        if (!qrDialog.open) qrDialog.showModal();
      } catch {
        form.submit();
      } finally {
        if (qrRegenBtn) qrRegenBtn.disabled = false;
      }
    };

    for (const form of document.querySelectorAll('[data-member-qr-form]')) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        requestMemberQr(form);
      });
    }

    qrRegenBtn?.addEventListener('click', () => {
      if (activeQrForm) requestMemberQr(activeQrForm);
    });

    qrCopyBtn?.addEventListener('click', async () => {
      if (!activeQrUrl) return;
      try {
        await navigator.clipboard.writeText(activeQrUrl);
        qrCopyBtn.textContent = 'Copied!';
        if (copyTimer) window.clearTimeout(copyTimer);
        copyTimer = window.setTimeout(() => {
          qrCopyBtn.textContent = 'Copy link';
        }, 2000);
      } catch {
        qrCopyBtn.textContent = 'Copy failed';
      }
    });

    qrDialog.addEventListener('close', () => {
      clearCountdown();
      if (copyTimer) {
        window.clearTimeout(copyTimer);
        copyTimer = null;
      }
      if (qrCopyBtn) qrCopyBtn.textContent = 'Copy link';
    });
  }
})();
