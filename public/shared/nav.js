// Injects the app-style bottom navigation into pages that include this file.
// No framework/build step: one shared script, one shared stylesheet.

(function () {
  // Staff/admin use the desktop-style tools and should not see the student
  // app navigation. Keep the page usable without the fixed bottom bar.
  let user = null;
  try {
    if (window.Kahe && typeof window.Kahe.getUser === 'function') user = window.Kahe.getUser();
  } catch (err) {
    user = null;
  }
  if (user && (user.role === 'staff' || user.role === 'admin')) {
    document.body.classList.add('staff-view');
    return;
  }

  const path = window.location.pathname.replace(/\/+$/, '') || '/index.html';

  const icons = {
    home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.8V21h13V9.8"/><path d="M9.5 21v-6h5v6"/></svg>',
    canteen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3v7"/><path d="M9 3v7"/><path d="M7.5 10v11"/><path d="M15 3v8a2 2 0 0 0 4 0V3"/><path d="M17 11v10"/></svg>',
    bus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10a3 3 0 0 1 3 3v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a3 3 0 0 1 3-3Z"/><path d="M4 10h16"/><path d="M8 18v2"/><path d="M16 18v2"/><circle cx="8.5" cy="14.5" r="1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="14.5" r="1" fill="currentColor" stroke="none"/></svg>',
    messages: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v10H7l-3 4V5z"/><path d="M8 9h8"/><path d="M8 12h5"/></svg>',
    profile: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Z"/><path d="M4 20a8 8 0 0 1 16 0"/></svg>'
  };

  const tabs = [
    { key: 'home', label: 'Home', href: '/index.html', paths: ['/', '/index.html'] },
    { key: 'canteen', label: 'Canteen', href: '/canteen/menu.html', paths: ['/canteen/menu.html', '/canteen/checkout.html', '/canteen/manage-menu.html'] },
    { key: 'bus', label: 'Bus', href: '/bus/index.html', paths: ['/bus/index.html'] },
    { key: 'messages', label: 'Messages', href: '/messages/index.html', paths: ['/messages/index.html'] },
    { key: 'profile', label: 'Profile', href: '/student/index.html', paths: ['/student/index.html', '/settings/index.html', '/student/fees.html', '/student/attendance.html', '/student/id-card.html', '/student/notifications.html'] }
  ];

  // Parent role sees linked-children dashboard and their notifications instead
  // of the student-focused tabs.
  if (user && user.role === 'parent') {
    tabs.splice(0, tabs.length);
    tabs.push(
      { key: 'home', label: 'Home', href: '/parent/index.html', paths: ['/parent/index.html'] },
      { key: 'messages', label: 'Messages', href: '/messages/index.html', paths: ['/messages/index.html'] },
      { key: 'notifications', label: 'Notifications', href: '/parent/notifications.html', paths: ['/parent/notifications.html'] },
      { key: 'profile', label: 'My children', href: '/parent/index.html', paths: ['/parent/index.html'] }
    );
  }

  const active = tabs.find(tab => tab.paths.includes(path));

  const nav = document.createElement('nav');
  nav.className = 'bottom-nav';
  nav.setAttribute('aria-label', 'Main navigation');
  nav.innerHTML = tabs.map(tab => `
    <a class="nav-tab ${active && active.key === tab.key ? 'active' : ''}"
       href="${tab.href}"
       ${active && active.key === tab.key ? 'aria-current="page"' : ''}>
      <span class="nav-icon" aria-hidden="true">${icons[tab.key] || ''}</span>
      <span class="nav-label">${tab.label}</span>
    </a>
  `).join('');

  document.body.classList.add('has-bottom-nav');
  document.body.appendChild(nav);
})();
