// PWA bootstrap (task 06). Deliberately page-independent: any page (live now,
// the hub later) can load this module without edits to the page itself.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
      console.warn('[evvy] service worker registration failed:', err.message);
    });
  });
}

// Custom install flow: capture the browser prompt and let the page trigger it
// (live.html shows an "Install app" button when this fires).
let deferredPrompt = null;

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredPrompt = event;
  document.dispatchEvent(new CustomEvent('evvy:installable'));
});

export function canInstall() {
  return deferredPrompt !== null;
}

export async function promptInstall() {
  if (!deferredPrompt) return false;
  deferredPrompt.prompt();
  const choice = await deferredPrompt.userChoice;
  deferredPrompt = null;
  return choice.outcome === 'accepted';
}
