// Hardened landing script for carnivalcamps.github.io (no inline JS -> strict Content-Security-Policy)
(() => {
  'use strict';

  const OFFICIAL_LINKS = Object.freeze({
    play: 'https://play.google.com/store/apps/details?id=com.etolapp.app',
    ios: 'https://carnivalcamps.github.io/etolapp/?instalar=ios',
  });

  const ua = navigator.userAgent || '';
  const isAndroid = /Android/i.test(ua);
  const isIOS = (/iPad|iPhone|iPod/.test(ua) && !window.MSStream) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // On Android devices, hide the iOS/PC Web companion button & PC QR box so users go straight to Google Play
  if (isAndroid) {
    const webBtn = document.getElementById('etolapp-web-cta');
    const pcQrBox = document.getElementById('pc-qr-bridge');
    const iosNote = document.getElementById('ios-clarity-note');
    if (webBtn) webBtn.style.display = 'none';
    if (pcQrBox) pcQrBox.style.display = 'none';
    if (iosNote) iosNote.style.display = 'none';
  } else if (isIOS) {
    // On iPhone / iPad, hide the PC-to-phone QR box and highlight the Web App shortcut button
    const pcQrBox = document.getElementById('pc-qr-bridge');
    if (pcQrBox) pcQrBox.style.display = 'none';
    const webBtn = document.getElementById('etolapp-web-cta');
    if (webBtn) {
      webBtn.style.background = '#D94E1F';
      webBtn.style.color = '#FFFFFF';
      webBtn.style.borderColor = '#D94E1F';
      webBtn.textContent = 'Abrir App Web para iPhone / iPad';
    }
  }

  document.querySelectorAll('[data-copy-official]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.getAttribute('data-copy-official');
      const targetUrl = key === 'play' ? OFFICIAL_LINKS.play : OFFICIAL_LINKS.ios;
      const original = btn.textContent;
      try {
        await navigator.clipboard.writeText(targetUrl);
        btn.textContent = '¡Enlace oficial copiado!';
      } catch (_) {
        btn.textContent = targetUrl;
      }
      setTimeout(() => { btn.textContent = original; }, 2200);
    });
  });
})();
