(() => {
  'use strict';

  // 1. Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // 2. Native <dialog> open/close + Safari closedby="any" fallback
  document.addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-dialog-open]');
    if (openBtn) {
      const dlg = document.getElementById(openBtn.getAttribute('data-dialog-open'));
      if (dlg && typeof dlg.showModal === 'function') {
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
    settingsMenu.addEventListener('toggle', (e) => {
      const isOpen = e.newState === 'open';
      settingsBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');

      if (isOpen && !CSS.supports('position-area', 'block-end')) {
        const btnRect = settingsBtn.getBoundingClientRect();
        const menuRect = settingsMenu.getBoundingClientRect();
        const top = Math.min(window.innerHeight - menuRect.height - 8, btnRect.bottom + 6);
        const left = Math.max(
          8,
          Math.min(btnRect.right - menuRect.width, window.innerWidth - menuRect.width - 8)
        );
        settingsMenu.style.top = `${top}px`;
        settingsMenu.style.left = `${left}px`;
      }
    });
  }

  // 4. Dynamic Chore Form Fieldsets
  const choreForm = document.querySelector('[data-chore-form]');
  if (choreForm) {
    const assignSelect = choreForm.querySelector('[data-toggle-source="assignment"]');
    const schedSelect = choreForm.querySelector('[data-toggle-source="schedule"]');

    const syncChoreForm = () => {
      if (assignSelect) {
        const val = assignSelect.value;
        choreForm.querySelector('[data-assign-group="single"]').hidden = val !== 'member';
        choreForm.querySelector('[data-assign-group="multi"]').hidden = val === 'member';
        choreForm.querySelector('[data-assign-group="rotate"]').hidden = val !== 'rotate_weekly';
      }
      if (schedSelect) {
        const val = schedSelect.value;
        choreForm.querySelector('[data-sched-group="daily"]').hidden = val !== 'daily';
        choreForm.querySelector('[data-sched-group="every_n_weeks"]').hidden =
          val !== 'every_n_weeks';
      }
    };

    assignSelect?.addEventListener('change', syncChoreForm);
    schedSelect?.addEventListener('change', syncChoreForm);
    syncChoreForm();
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

  // 6. Optimistic Tick -> Toast + Recently Completed List ("Not done" button)
  const toastEl = document.getElementById('toast-region');
  const recentSection = document.getElementById('recently-completed-section');
  const recentList = document.getElementById('recently-completed-list');
  const recentCountEl = document.querySelector('[data-recent-count]');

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
    setTimeout(() => {
      toastEl.hidden = true;
    }, 10000);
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
      showUndoToast(occId, title, isApproval);

      if (!isApproval) {
        appendRecentlyCompleted(occId, title, csrfToken);
        const currentRemaining = Number(remEl?.textContent || 0);
        const currentTotal = Number(totalEl?.textContent || 0);
        const nextRemaining = Math.max(0, currentRemaining - 1);
        const remainingOverdue = document.querySelectorAll('.chore-row.is-overdue').length > 0;
        updateProgressRing(nextRemaining, currentTotal, remainingOverdue);
      }
    } catch {
      form.submit();
    }
  });

  // 7. Web Push Subscribe
  const pushBtn = document.getElementById('enable-push-btn');
  if (pushBtn && 'Notification' in window && 'serviceWorker' in navigator) {
    if (Notification.permission === 'granted') {
      navigator.serviceWorker.ready
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => {
          if (sub) {
            document.getElementById('push-banner')?.setAttribute('hidden', '');
            document.getElementById('push-test-bar')?.removeAttribute('hidden');
          }
        })
        .catch(() => {});
    }

    pushBtn.addEventListener('click', async () => {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return;
      const vapidKey = pushBtn.getAttribute('data-vapid');
      if (!vapidKey) return;

      const padding = '='.repeat((4 - (vapidKey.length % 4)) % 4);
      const base64 = (vapidKey + padding).replace(/-/g, '+').replace(/_/g, '/');
      const rawData = atob(base64);
      const appServerKey = new Uint8Array(rawData.length);
      for (let i = 0; i < rawData.length; i += 1) {
        appServerKey[i] = rawData.charCodeAt(i);
      }

      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey,
      });

      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sub.toJSON()),
      });
      if (res.ok) {
        document.getElementById('push-banner')?.setAttribute('hidden', '');
        document.getElementById('push-test-bar')?.removeAttribute('hidden');
      }
    });
  }

  // 8. 20s polling while visible
  const adminPage = document.querySelector('[data-admin-page]');
  if (meHero || adminPage) {
    let timer = null;
    const poll = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        if (meHero) {
          const res = await fetch('/me/summary.json');
          if (res.ok) {
            const data = await res.json();
            updateProgressRing(data.outstandingCount, data.totalForRing, data.overdue > 0);
          }
        } else if (adminPage) {
          await fetch('/admin/summary.json');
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
})();
