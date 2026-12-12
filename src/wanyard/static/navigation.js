// The same destinations and order are used in the desktop bar and mobile menu.
customElements.define('wanyard-nav', class extends HTMLElement {
  connectedCallback() {
    if (this.firstElementChild) return;
    const pages = [
      ['wall', 'Live wall', '/?view=wall'],
      ['viewer', 'Viewer', '/?source=all'],
      ['detections', 'Detections', '/detections'],
      ['timelapse', 'Timelapse', '/timelapse'],
      ['archive', 'Archive', '/archive'],
      ['spatial', 'Spatial', '/spatial'],
      ['settings', 'Settings', '/settings'],
    ];
    const current = this.getAttribute('page');
    this.innerHTML = `
      <a class="wy-brand" href="/?view=wall" aria-label="Wanyard live wall">
        <img src="/assets/favicon.svg" alt="" width="22" height="22"><span>Wanyard</span>
      </a>
      <button type="button" class="wy-toggle" aria-expanded="false" aria-controls="wy-pages">
        <span></span>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="m3 5 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <nav id="wy-pages" aria-label="Main"></nav>`;
    const button = this.querySelector('button');
    const links = this.querySelector('nav');
    for (const [key, label, href] of pages) {
      const link = document.createElement('a');
      link.dataset.page = key;
      link.href = href;
      link.textContent = label;
      if (key === current) {
        link.setAttribute('aria-current', 'page');
        button.querySelector('span').textContent = label;
        button.setAttribute('aria-label', label + ', navigation menu');
      }
      links.append(link);
    }

    const close = () => button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
    });
    this.addEventListener('keydown', event => {
      if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
        event.preventDefault();
        close();
        button.focus();
      }
    });
    links.addEventListener('click', close);
    document.addEventListener('pointerdown', event => { if (!this.contains(event.target)) close(); });
    document.addEventListener('focusin', event => { if (!this.contains(event.target)) close(); });
    window.addEventListener('pagehide', close);
    matchMedia('(max-width: 1050px)').addEventListener('change', close);
  }
});
