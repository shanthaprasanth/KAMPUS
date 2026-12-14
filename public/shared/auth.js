// Shared helper used by every page. Kept dependency-free (no build step)
// so any plain HTML page can just <script src="/shared/auth.js"></script>.

const Kahe = {
  getToken() {
    return localStorage.getItem('kahe_token');
  },
  setToken(token) {
    localStorage.setItem('kahe_token', token);
  },
  getUser() {
    const raw = localStorage.getItem('kahe_user');
    return raw ? JSON.parse(raw) : null;
  },
  setUser(user) {
    localStorage.setItem('kahe_user', JSON.stringify(user));
  },
  logout() {
    localStorage.removeItem('kahe_token');
    localStorage.removeItem('kahe_user');
    window.location.href = '/login.html';
  },
  // Redirect to login if not authenticated. Call at top of protected pages.
  requireLogin() {
    if (!this.getToken()) {
      window.location.href = '/login.html';
    }
  },
  // Wrapper around fetch that attaches the JWT and handles JSON.
  async api(path, options = {}) {
    const headers = options.headers || {};
    headers['Content-Type'] = 'application/json';
    const token = this.getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));

    if (res.status === 401 && token) {
      // Only a protected request with a saved token means our session expired.
      // A failed login also returns 401, but must let the page show its error.
      this.logout();
      throw new Error('Session expired');
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  },

  // ---- UI helpers (used by redesigned pages) ----
  escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[ch]));
  },

  getInitials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'U';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  },

  formatDate(value, options) {
    if (!value) return '';
    const raw = String(value);
    // SQLite datetime('now') gives "YYYY-MM-DD HH:MM:SS" (UTC) - treat as UTC.
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
      ? raw.replace(' ', 'T') + 'Z'
      : raw;
    const date = new Date(normalized);
    if (!Number.isFinite(date.getTime())) return this.escapeHtml(raw);
    return date.toLocaleString('en-IN', options || { dateStyle: 'medium', timeStyle: 'short' });
  },

  formatDateLong(date) {
    const d = date instanceof Date ? date : new Date(date);
    return d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  },

  isStaff() {
    const user = this.getUser();
    return !!(user && (user.role === 'staff' || user.role === 'admin'));
  },

  syncStaffHeader() {
    const staff = this.isStaff();
    document.querySelectorAll('[data-staff-only]').forEach((el) => {
      el.style.display = staff ? '' : 'none';
    });
    document.querySelectorAll('[data-student-only]').forEach((el) => {
      el.style.display = staff ? 'none' : '';
    });
  },

  initShell(activePage) {
    const user = this.getUser();
    if (!user) return;

    // Fill user info
    const nameEls = document.querySelectorAll('[data-user-name]');
    nameEls.forEach((el) => { el.textContent = user.name; });
    const roleEls = document.querySelectorAll('[data-user-role]');
    roleEls.forEach((el) => { el.textContent = user.role; });
    const avatarEls = document.querySelectorAll('[data-user-avatar]');
    const initials = this.getInitials(user.name);
    avatarEls.forEach((el) => { el.textContent = initials; });

    // Active nav
    if (activePage) {
      document.querySelectorAll(`[data-nav="${activePage}"]`).forEach((el) => {
        el.classList.add('active');
        el.setAttribute('aria-current', 'page');
      });
    }

    // Role-based nav visibility
    this.syncStaffHeader();

    // Logout
    document.querySelectorAll('[data-logout]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        this.logout();
      });
    });

    // Mobile sidebar
    const sidebar = document.querySelector('.sidebar');
    const overlay = document.querySelector('.sidebar-overlay');
    const menuBtn = document.querySelector('[data-menu-toggle]');
    const closeMenu = () => {
      sidebar && sidebar.classList.remove('open');
      overlay && overlay.classList.remove('open');
      document.body.classList.remove('no-scroll');
    };
    const openMenu = () => {
      sidebar && sidebar.classList.add('open');
      overlay && overlay.classList.add('open');
      document.body.classList.add('no-scroll');
    };
    if (menuBtn) {
      menuBtn.addEventListener('click', () => {
        if (sidebar && sidebar.classList.contains('open')) closeMenu();
        else openMenu();
      });
    }
    if (overlay) overlay.addEventListener('click', closeMenu);
    document.querySelectorAll('.sidebar .nav-item').forEach((link) => {
      link.addEventListener('click', closeMenu);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMenu();
    });

    // Header date
    const dateEl = document.querySelector('[data-header-date]');
    if (dateEl) {
      dateEl.textContent = this.formatDateLong(new Date());
    }
  }
};
