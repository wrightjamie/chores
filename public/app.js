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

  // 3. Dynamic Chore Form Fieldsets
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

  // 4. App Badge & Live 20s Polling when visible
  const meHero = document.querySelector('[data-me-page]');
  const updateBadge = (count) => {
    if (!('setAppBadge' in navigator)) return;
    if (count > 0) {
      navigator.setAppBadge(count).catch(() => {});
    } else if ('clearAppBadge' in navigator) {
      navigator.clearAppBadge().catch(() => {});
    }
  };

  if (meHero) {
    updateBadge(Number(meHero.getAttribute('data-outstanding') || 0));
  }

  // Optimistic tick + Undo toast on /me
  const toastEl = document.getElementById('toast-region');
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
      undoBtn.textContent = 'Undo';
      undoBtn.addEventListener('click', async () => {
        const res = await fetch(`/api/occurrences/${occId}/undo`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (res.ok) {
          window.location.reload();
        }
      });
      toastEl.appendChild(undoBtn);
    }

    toastEl.hidden = false;
    setTimeout(() => {
      toastEl.hidden = true;
    }, 10000);
  };

  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-done-form]');
    if (!form) return;
    e.preventDefault();

    const row = form.closest('[data-occ-id]');
    const occId = row?.getAttribute('data-occ-id');
    const title = row?.querySelector('.chore-title')?.textContent || 'Chore';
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

      const remEl = document.querySelector('[data-ring-remaining]');
      if (remEl && !isApproval) {
        const nextVal = Math.max(0, Number(remEl.textContent || 0) - 1);
        remEl.textContent = String(nextVal);
        updateBadge(nextVal);
      }
    } catch {
      form.submit();
    }
  });

  // 5. Web Push Subscribe
  const pushBtn = document.getElementById('enable-push-btn');
  if (pushBtn && 'Notification' in window && 'serviceWorker' in navigator) {
    if (Notification.permission === 'granted') {
      navigator.serviceWorker.ready
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => {
          if (sub) document.getElementById('push-banner')?.setAttribute('hidden', '');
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
      }
    });
  }

  // 6. 20s polling while visible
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
            updateBadge(data.outstandingCount);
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

  // 7. Accessible :user-invalid ARIA sync (Modern Web Guidance)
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
