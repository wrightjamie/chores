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

  // 6. Optimistic Tick -> Toast + Recently Completed / Waiting Check List
  const toastEl = document.getElementById('toast-region');
  const recentSection = document.getElementById('recently-completed-section');
  const recentList = document.getElementById('recently-completed-list');
  const recentCountEl = document.querySelector('[data-recent-count]');
  const waitingSection = document.getElementById('waiting-check-section');
  const waitingList = document.getElementById('waiting-check-list');
  const waitingCountEl = document.querySelector('[data-waiting-count]');
  const lockPillEl = document.querySelector('[data-lock-pill]');
  let toastTimer = null;

  const isUserBusy = () => {
    if (document.querySelector('dialog[open]')) return true;
    const active = document.activeElement;
    return Boolean(active && active.matches?.('input, select, textarea'));
  };

  const syncHeaderBadge = (count, hasOverdue) => {
    const meLink = document.querySelector('a[href="/me"]');
    if (!meLink) return;
    let badge = meLink.querySelector('.corner-badge');
    if (count > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'corner-badge';
        meLink.appendChild(badge);
      }
      badge.textContent = String(count);
      badge.classList.toggle('is-overdue', Boolean(hasOverdue));
    } else if (badge) {
      badge.remove();
    }
    meLink.setAttribute('aria-label', `My Chores: ${count} outstanding`);
    meLink.setAttribute('title', `My Chores (${count} outstanding)`);
  };

  const syncLockPill = (locked) => {
    if (!lockPillEl) return;
    lockPillEl.classList.toggle('is-locked', Boolean(locked));
    lockPillEl.classList.toggle('is-unlocked', !locked);
    lockPillEl.textContent = locked ? '🔒 Devices locked' : '🔓 Devices unlocked';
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
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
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

  const appendWaitingCheck = (occId, title, dueText) => {
    if (!waitingSection || !waitingList) return;
    const li = document.createElement('li');
    li.className = 'chore-row is-pending';
    li.setAttribute('data-occ-id', occId);

    const main = document.createElement('div');
    main.className = 'chore-main';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'chore-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.textContent = '👀';

    const textWrap = document.createElement('div');
    const titleDiv = document.createElement('div');
    titleDiv.className = 'chore-title';
    titleDiv.textContent = title;
    const metaDiv = document.createElement('div');
    metaDiv.className = 'chore-meta';
    metaDiv.textContent = dueText ? `Submitted · ${dueText}` : 'Submitted for check';

    textWrap.append(titleDiv, metaDiv);
    main.append(iconSpan, textWrap);

    const badge = document.createElement('span');
    badge.className = 'badge badge-warn';
    badge.textContent = 'Waiting 👀';

    li.append(main, badge);
    waitingList.prepend(li);
    waitingSection.hidden = false;
    const nextWaiting = Number(waitingCountEl?.textContent || 0) + 1;
    if (waitingCountEl) waitingCountEl.textContent = String(nextWaiting);
    if (meHero) meHero.setAttribute('data-pending-count', String(nextWaiting));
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

  const updateSectionAfterRemoval = (section) => {
    if (!section) return;
    const list = section.querySelector('.chore-list');
    const count = list ? list.querySelectorAll('.chore-row').length : 0;
    const countEl = section.querySelector('[data-section-count]');
    if (countEl) countEl.textContent = String(count);

    if (section.id === 'overdue-section' && count === 0) {
      section.hidden = true;
    } else if (section.id === 'today-section' && count === 0) {
      const emptyEl = document.getElementById('today-empty');
      if (emptyEl) emptyEl.hidden = false;
      if (list) list.hidden = true;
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
    const section = row?.closest('.chore-section');
    const occId = row?.getAttribute('data-occ-id');
    const title = row?.querySelector('.chore-title')?.textContent || 'Chore';
    const dueMeta = row?.querySelector('.chore-meta')?.textContent || '';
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
      updateSectionAfterRemoval(section);
      showUndoToast(occId, title, isApproval);

      if (isApproval) {
        appendWaitingCheck(occId, title, dueMeta);
      } else {
        appendRecentlyCompleted(occId, title, csrfToken);
        const currentRemaining = Number(remEl?.textContent || 0);
        const currentTotal = Number(totalEl?.textContent || 0);
        const nextRemaining = Math.max(0, currentRemaining - 1);
        const remainingOverdue =
          document.querySelectorAll('#overdue-section .chore-row').length > 0;
        updateProgressRing(nextRemaining, currentTotal, remainingOverdue);
        if (meHero) meHero.setAttribute('data-outstanding', String(nextRemaining));
        syncHeaderBadge(nextRemaining, remainingOverdue);
      }

      fetch('/me/summary.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((summary) => {
          if (!summary) return;
          updateProgressRing(summary.outstandingCount, summary.totalForRing, summary.overdue > 0);
          syncLockPill(summary.locked);
          syncHeaderBadge(summary.outstandingCount, summary.overdue > 0);
          if (meHero) {
            meHero.setAttribute('data-outstanding', String(summary.outstandingCount));
            meHero.setAttribute('data-pending-count', String(summary.pendingApproval));
          }
        })
        .catch(() => {});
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

  // 8. Live 20s polling while visible + 1s trigger countdowns
  const countdownEls = [...document.querySelectorAll('[data-countdown]')];
  if (countdownEls.length > 0) {
    let reloadScheduled = false;
    const formatCountdown = (secs) => {
      if (secs <= 0) return 'Starting…';
      if (secs < 60) return `${secs}s`;
      const m = Math.floor(secs / 60);
      const s = secs % 60;
      return `${m}m ${s}s`;
    };
    const updateCountdowns = () => {
      for (const el of countdownEls) {
        const current = Math.max(0, Number(el.getAttribute('data-countdown') || 0) - 1);
        el.setAttribute('data-countdown', String(current));
        el.textContent = formatCountdown(current);
        if (current === 0 && !reloadScheduled) {
          reloadScheduled = true;
          setTimeout(() => {
            if (!isUserBusy()) window.location.reload();
            else reloadScheduled = false;
          }, 2000);
        }
      }
    };
    for (const el of countdownEls) {
      el.textContent = formatCountdown(Number(el.getAttribute('data-countdown') || 0));
    }
    setInterval(updateCountdowns, 1000);
  }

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
            syncLockPill(data.locked);
            syncHeaderBadge(data.outstandingCount, data.overdue > 0);
            const prevOutstanding = Number(meHero.getAttribute('data-outstanding') || 0);
            const prevPending = Number(meHero.getAttribute('data-pending-count') || 0);
            const prevIncomingTrades = Number(meHero.getAttribute('data-incoming-trades') || 0);
            if (
              (data.outstandingCount !== prevOutstanding ||
                data.pendingApproval !== prevPending ||
                data.incomingTradesCount !== prevIncomingTrades) &&
              !isUserBusy()
            ) {
              window.location.reload();
            }
          }
        } else if (adminPage) {
          const res = await fetch('/admin/summary.json');
          if (res.ok) {
            const data = await res.json();
            const prevQc = Number(adminPage.getAttribute('data-qc-count') || 0);
            const prevSig = adminPage.getAttribute('data-active-runs-sig') || '';
            const nextSig = (data.activeRuns || []).map((r) => `${r.id}:${r.status}`).join(',');
            if ((data.qcCount !== prevQc || nextSig !== prevSig) && !isUserBusy()) {
              window.location.reload();
              return;
            }
            for (const m of data.members || []) {
              const row = document.querySelector(`.member-status-row[data-member-id="${m.id}"]`);
              if (!row) continue;
              const countEl = row.querySelector('[data-member-count]');
              if (countEl) countEl.textContent = `${m.outstanding} left`;
              const overdueEl = row.querySelector('[data-member-overdue]');
              if (overdueEl) {
                overdueEl.textContent = `${m.overdue} overdue`;
                overdueEl.hidden = !(m.overdue > 0);
              }
              const qcEl = row.querySelector('[data-member-qc]');
              if (qcEl) {
                qcEl.textContent = `${m.pendingApproval || 0} QC`;
                qcEl.hidden = !(m.pendingApproval > 0);
              }
              const lockEl = row.querySelector('[data-member-lock]');
              if (lockEl) {
                lockEl.classList.toggle('is-locked', Boolean(m.locked));
                lockEl.classList.toggle('is-unlocked', !m.locked);
                lockEl.textContent = m.locked ? '🔒' : '🔓';
                lockEl.setAttribute('aria-label', m.locked ? 'Devices locked' : 'Devices unlocked');
                const haPart = m.lastResult ? ` · HA: ${m.lastResult}` : '';
                lockEl.setAttribute(
                  'title',
                  `${m.locked ? 'Devices locked' : 'Devices unlocked'}${haPart}`
                );
              }
            }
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

  // 10b. Chore Trading Dialog & Partner Chore Filtering
  const tradeDialog = document.getElementById('trade-dialog');
  if (tradeDialog) {
    const offeredIdInput = tradeDialog.querySelector('[data-trade-offered-id]');
    const summaryEl = tradeDialog.querySelector('[data-trade-summary]');
    const partnerSelect = tradeDialog.querySelector('[data-trade-partner]');
    const requestedSelect = tradeDialog.querySelector('[data-trade-requested]');
    const noteInput = tradeDialog.querySelector('[data-trade-note]');

    const syncTradePartnerOptions = () => {
      if (!partnerSelect || !requestedSelect) return;
      const partnerId = partnerSelect.value;
      const opts = requestedSelect.querySelectorAll('option[data-owner-id]');
      for (const opt of opts) {
        const hide = opt.getAttribute('data-owner-id') !== partnerId;
        opt.hidden = hide;
        opt.disabled = hide;
      }
    };

    partnerSelect?.addEventListener('change', () => {
      if (requestedSelect) requestedSelect.value = '';
      syncTradePartnerOptions();
    });

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-trade-open]');
      if (!btn) return;
      const occId = btn.getAttribute('data-trade-occ-id') || '';
      const occTitle = btn.getAttribute('data-trade-occ-title') || 'Chore';
      const occIcon = btn.getAttribute('data-trade-occ-icon') || '✅';
      const occDue = btn.getAttribute('data-trade-occ-due') || '';
      if (offeredIdInput) offeredIdInput.value = occId;
      if (summaryEl) {
        summaryEl.textContent = `Offering: ${occIcon} ${occTitle}${occDue ? ` (due ${occDue})` : ''}`;
      }
      if (noteInput) noteInput.value = '';
      if (requestedSelect) requestedSelect.value = '';
      syncTradePartnerOptions();
      if (typeof tradeDialog.showModal === 'function') {
        tradeDialog.showModal();
      }
    });

    syncTradePartnerOptions();
  }

  // 11. Accessible :user-invalid ARIA sync (Modern Web Guidance)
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
