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

  const tabs = [
    { key: 'home', label: 'Home', icon: '🏠', href: '/index.html', paths: ['/', '/index.html'] },
    {
      key: 'canteen',
      label: 'Canteen',
      icon: '🍽️',
      href: '/canteen/menu.html',
      paths: ['/canteen/menu.html', '/canteen/checkout.html', '/canteen/manage-menu.html']
    },
    { key: 'bus', label: 'Bus', icon: '🚌', href: '/bus/index.html', paths: ['/bus/index.html'] },
    {
      key: 'orders',
      label: 'Orders',
      icon: '🧾',
      href: '/canteen/orders.html',
      paths: ['/canteen/orders.html', '/canteen/refunds.html']
    },
    { key: 'profile', label: 'Profile', icon: '👤', href: '/student/index.html', paths: ['/student/index.html'] }
  ];

  const active = tabs.find(tab => tab.paths.includes(path));

  const nav = document.createElement('nav');
  nav.className = 'bottom-nav';
  nav.setAttribute('aria-label', 'Main navigation');
  nav.innerHTML = tabs.map(tab => `
    <a class="nav-tab ${active && active.key === tab.key ? 'active' : ''}"
       href="${tab.href}"
       ${active && active.key === tab.key ? 'aria-current="page"' : ''}>
      <span class="nav-icon" aria-hidden="true">${tab.icon}</span>
      <span class="nav-label">${tab.label}</span>
    </a>
  `).join('');

  document.body.classList.add('has-bottom-nav');
  document.body.appendChild(nav);
})();
